// — 8x8 Tile Classification, Indirect Dispatch,
// Dynamic 1x1 Full-Res / 2x2 Half-Res Reflections, and PrevSceneColor SS Trace Pass Wiring.
//
// Keeps reflection tile buffer/shader lifecycle and RenderGraph pass registration modular so
// `dynamic-gi-feature.ts` stays concise and easy to maintain.

import {
  WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES,
  WGSL_DYNAMIC_GI_REFL_DENOISE,
  WGSL_DYNAMIC_GI_REFL_RESOLVE,
  WGSL_DYNAMIC_GI_REFL_SPATIAL,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
} from '../../kernel/dynamic-gi-wgsl.js';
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
} from '../kernel-primitives.js';
import type { KernelStandardCloudShadow, KernelStandardPipelineFrame } from '../types.js';
import {
  addCustomHitClearPass,
  addCustomHitResolvePasses,
  type CustomHitPassContext,
  type DynamicGiCustomHitBuffers,
  type DynamicGiCustomHitGraphHandles,
} from './dynamic-gi-custom-hit.js';

export type DynamicGiReflectionDownsampleFactor = 1 | 2;

export const DYNAMIC_GI_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES = 20;
export const DYNAMIC_GI_REFL_PBR_HIT_NUM_BUCKETS = 128;

const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_BUF_USAGE = 0x100 | STORAGE_BUF_USAGE;
const INDIRECT_ARGS_BYTES = 16;
const PBR_HIT_INDIRECT_ARGS_BYTES = 32;

export const WGSL_DYNAMIC_GI_REFL_PBR_HIT_CLEAR = /* wgsl */ `
struct ReflPbrHitBookmarkClear {
  ray_idx: u32,
  hit_t_bits: u32,
  inst_flags: u32,
  prim_id: u32,
  bary_packed: u32,
};

@group(0) @binding(0) var<storage, read_write> s_pbr_hit_ctrl: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> s_pbr_hit_queue: array<ReflPbrHitBookmarkClear>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  atomicStore(&s_pbr_hit_ctrl[0], 0u);
  atomicStore(&s_pbr_hit_ctrl[1], arrayLength(&s_pbr_hit_queue));
  atomicStore(&s_pbr_hit_ctrl[2], 0u);
  atomicStore(&s_pbr_hit_ctrl[3], 0u);
}
`;

// Indirect dispatch setup (`cs_pbr_hit_count`) for 1-pass workgroup-local 128-bin sort + Stage 2 shade.
// Writes two 16-byte indirect dispatch commands into `s_pbr_hit_indirect` (32 bytes total):
// - Offset 0  ([0..3]): Stage 2 shade dispatch ((hit_cnt + 63) >> 6, 1, 1) + hit_cnt
// - Offset 16 ([4..7]): 128-bin local sort dispatch ((hit_cnt + 4095) >> 12, 1, 1) + hit_cnt
export const WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_pbr_hit_ctrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> s_pbr_hit_indirect: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_pbr_hit_count() {
  let raw_cnt = s_pbr_hit_ctrl[0];
  let cap = s_pbr_hit_ctrl[1];
  let hit_cnt = min(raw_cnt, cap);
  let shade_wgs = (hit_cnt + 63u) >> 6u;
  s_pbr_hit_indirect[0] = shade_wgs;
  s_pbr_hit_indirect[1] = select(0u, 1u, shade_wgs > 0u);
  s_pbr_hit_indirect[2] = select(0u, 1u, shade_wgs > 0u);
  s_pbr_hit_indirect[3] = hit_cnt;

  let sort_wgs = (hit_cnt + 4095u) >> 12u;
  s_pbr_hit_indirect[4] = sort_wgs;
  s_pbr_hit_indirect[5] = select(0u, 1u, sort_wgs > 0u);
  s_pbr_hit_indirect[6] = select(0u, 1u, sort_wgs > 0u);
  s_pbr_hit_indirect[7] = hit_cnt;
}
`;

// (`ReflectionSortTracesByMaterialCS`):
// 1-pass workgroup-local 128-bin counting sort (256 threads x 16 elements = 4,096 hits/WG).
// Uses exactly 1 KiB WGSM (`wg_bin_counts[128]` + `wg_bin_offsets[128]`) and ZERO global atomics,
// preserving 4096-hit Morton spatial locality while sorting into 128 coherent material bins.
export const WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL = /* wgsl */ `
struct ReflPbrHitBookmarkHdr {
  ray_idx: u32,
  hit_t_bits: u32,
  inst_flags: u32,
  prim_id: u32,
  bary_packed: u32,
};

const SORT_WG_SIZE: u32 = 256u;
const SORT_NUM_BINS: u32 = 128u;
const SORT_ELEMENTS_PER_THREAD: u32 = 16u;
const SORT_NUM_ELEMENTS: u32 = 4096u;

@group(0) @binding(0) var<storage, read> s_pbr_hit_indirect: array<u32>;
@group(0) @binding(1) var<storage, read> s_pbr_hit_queue: array<ReflPbrHitBookmarkHdr>;
@group(0) @binding(2) var<storage, read_write> s_pbr_sorted_indices: array<u32>;

var<workgroup> wg_bin_counts: array<atomic<u32>, 128>;
var<workgroup> wg_bin_offsets: array<u32, 128>;

@compute @workgroup_size(256, 1, 1)
fn cs_pbr_hit_sort_local(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let tid = lid.x;
  if (tid < SORT_NUM_BINS) {
    atomicStore(&wg_bin_counts[tid], 0u);
    wg_bin_offsets[tid] = 0u;
  }
  workgroupBarrier();

  let total = min(
    s_pbr_hit_indirect[3],
    min(arrayLength(&s_pbr_hit_queue), arrayLength(&s_pbr_sorted_indices)),
  );
  let group_base = wid.x * SORT_NUM_ELEMENTS;

  var local_bins: array<u32, 16>;
  var local_ranks: array<u32, 16>;

  for (var e: u32 = 0u; e < SORT_ELEMENTS_PER_THREAD; e = e + 1u) {
    let idx = group_base + e * SORT_WG_SIZE + tid;
    if (idx < total) {
      let bin = (s_pbr_hit_queue[idx].inst_flags >> 24u) & 127u;
      local_bins[e] = bin;
      local_ranks[e] = atomicAdd(&wg_bin_counts[bin], 1u);
    }
  }
  workgroupBarrier();

  if (tid < SORT_NUM_BINS) {
    wg_bin_offsets[tid] = atomicLoad(&wg_bin_counts[tid]);
  }

  // Parallel in-place Blelloch exclusive prefix sum over 128 bins (strictly uniform barriers).
  var offset: u32 = 1u;
  for (var d: u32 = SORT_NUM_BINS >> 1u; d > 0u; d = d >> 1u) {
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      wg_bin_offsets[bi] = wg_bin_offsets[bi] + wg_bin_offsets[ai];
    }
    offset = offset << 1u;
  }

  workgroupBarrier();
  if (tid == 0u) {
    wg_bin_offsets[SORT_NUM_BINS - 1u] = 0u;
  }

  for (var d: u32 = 1u; d < SORT_NUM_BINS; d = d << 1u) {
    offset = offset >> 1u;
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      let tmp = wg_bin_offsets[ai];
      wg_bin_offsets[ai] = wg_bin_offsets[bi];
      wg_bin_offsets[bi] = wg_bin_offsets[bi] + tmp;
    }
  }
  workgroupBarrier();

  for (var e: u32 = 0u; e < SORT_ELEMENTS_PER_THREAD; e = e + 1u) {
    let idx = group_base + e * SORT_WG_SIZE + tid;
    if (idx < total) {
      let bin = local_bins[e];
      let dst = group_base + wg_bin_offsets[bin] + local_ranks[e];
      s_pbr_sorted_indices[dst] = idx;
    }
  }
}
`;

export const WGSL_DYNAMIC_GI_REFL_PBR_HIT_SCATTER = WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL;

export const WGSL_DYNAMIC_GI_REFL_FF_CLEAR = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> s_ff_ctrl: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> s_ff_rays: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  atomicStore(&s_ff_ctrl[0], 0u);
  atomicStore(&s_ff_ctrl[1], arrayLength(&s_ff_rays));
  atomicStore(&s_ff_ctrl[2], 0u);
  atomicStore(&s_ff_ctrl[3], 0u);
}
`;

export const WGSL_DYNAMIC_GI_REFL_FF_SETUP_INDIRECT = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_ff_ctrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> s_ff_indirect: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let cnt = min(s_ff_ctrl[0], s_ff_ctrl[1]);
  let wgs = (cnt + 63u) >> 6u;
  s_ff_indirect[0] = wgs;
  s_ff_indirect[1] = select(0u, 1u, wgs > 0u);
  s_ff_indirect[2] = select(0u, 1u, wgs > 0u);
  s_ff_indirect[3] = cnt;
}
`;

export const WGSL_DYNAMIC_GI_REFL_PBR_HIT_SETUP_INDIRECT = WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT;

export interface DynamicGiReflPbrHitShaders {
  readonly clearCtrl: ShaderProgramId;
  readonly traceStage1: ShaderProgramId;
  readonly setupIndirect: ShaderProgramId;
  readonly pbrHitScatter: ShaderProgramId;
  readonly shadeStage2: ShaderProgramId;
}

export function registerDynamicGiReflPbrHitShaders(
  assets: KernelAssetApi,
  name: string,
): Result<DynamicGiReflPbrHitShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const specs = [
    ['clearCtrl', WGSL_DYNAMIC_GI_REFL_PBR_HIT_CLEAR, 'cs_main', 'clear'],
    ['traceStage1', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'cs_trace_stage1', 'stage1'],
    ['setupIndirect', WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT, 'cs_pbr_hit_count', 'count'],
    ['pbrHitScatter', WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL, 'cs_pbr_hit_sort_local', 'sort'],
    ['shadeStage2', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'cs_shade_pbr_hits', 'stage2'],
  ] as const;
  const out: Record<string, ShaderProgramId> = {};
  for (const [key, code, entry, tag] of specs) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      label: `${name}.reflPbrHit.${tag}`,
    });
    if (!r.ok) {
      cleanup();
      return r;
    }
    created.push(r.value);
    out[key] = r.value;
  }
  return ok(out as unknown as DynamicGiReflPbrHitShaders);
}

export function destroyDynamicGiReflPbrHitShaders(
  assets: KernelAssetApi,
  shaders: DynamicGiReflPbrHitShaders,
): void {
  assets.destroyShaderProgram(shaders.clearCtrl);
  assets.destroyShaderProgram(shaders.traceStage1);
  assets.destroyShaderProgram(shaders.setupIndirect);
  assets.destroyShaderProgram(shaders.pbrHitScatter);
  assets.destroyShaderProgram(shaders.shadeStage2);
}

export interface DynamicGiReflPbrHitBuffers {
  capacity: number;
  ctrl: BufferId;
  indirectArgs: BufferId;
  queue: BufferId;
  sortedIndices: BufferId;
}

export interface DynamicGiReflPbrHitGraphHandles {
  readonly ctrl: KernelGraphBufferHandle;
  readonly indirectArgs: KernelGraphBufferHandle;
  readonly queue: KernelGraphBufferHandle;
  readonly sortedIndices: KernelGraphBufferHandle;
}

export function createDynamicGiReflPbrHitBuffers(): DynamicGiReflPbrHitBuffers {
  const z = 0 as BufferId;
  return {
    capacity: 0,
    ctrl: z,
    indirectArgs: z,
    queue: z,
    sortedIndices: z,
  };
}

export function destroyDynamicGiReflPbrHitBuffers(
  assets: KernelAssetApi,
  bufs: DynamicGiReflPbrHitBuffers,
): void {
  const z = 0 as BufferId;
  if (bufs.ctrl !== 0) assets.destroyBuffer(bufs.ctrl);
  if (bufs.indirectArgs !== 0) assets.destroyBuffer(bufs.indirectArgs);
  if (bufs.queue !== 0) assets.destroyBuffer(bufs.queue);
  if (bufs.sortedIndices !== 0) assets.destroyBuffer(bufs.sortedIndices);
  bufs.ctrl = z;
  bufs.indirectArgs = z;
  bufs.queue = z;
  bufs.sortedIndices = z;
  bufs.capacity = 0;
}

export function ensureDynamicGiReflPbrHitBuffers(
  assets: KernelAssetApi,
  name: string,
  bufs: DynamicGiReflPbrHitBuffers,
  maxHits: number,
): boolean {
  const safeCap = Math.max(64, Math.floor(maxHits));
  if (
    bufs.capacity === safeCap &&
    bufs.queue !== 0 &&
    bufs.ctrl !== 0 &&
    bufs.indirectArgs !== 0 &&
    bufs.sortedIndices !== 0
  ) {
    return true;
  }
  destroyDynamicGiReflPbrHitBuffers(assets, bufs);
  const ctrlRes = assets.createBuffer({
    size: 16,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.refl.pbrHitCtrl`,
  });
  const indRes = assets.createBuffer({
    size: PBR_HIT_INDIRECT_ARGS_BYTES,
    usage: INDIRECT_BUF_USAGE,
    label: `${name}.refl.pbrHitIndirect`,
  });
  const qRes = assets.createBuffer({
    size: safeCap * DYNAMIC_GI_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.refl.pbrHitQueue`,
  });
  const sortRes = assets.createBuffer({
    size: safeCap * 4,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.refl.pbrSortedIndices`,
  });
  if (!ctrlRes.ok || !indRes.ok || !qRes.ok || !sortRes.ok) {
    if (ctrlRes.ok) assets.destroyBuffer(ctrlRes.value);
    if (indRes.ok) assets.destroyBuffer(indRes.value);
    if (qRes.ok) assets.destroyBuffer(qRes.value);
    if (sortRes.ok) assets.destroyBuffer(sortRes.value);
    return false;
  }
  bufs.ctrl = ctrlRes.value;
  bufs.indirectArgs = indRes.value;
  bufs.queue = qRes.value;
  bufs.sortedIndices = sortRes.value;
  bufs.capacity = safeCap;
  return true;
}

export function importDynamicGiReflPbrHitHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  bufs: DynamicGiReflPbrHitBuffers,
  dummyBuf: BufferId,
): Result<DynamicGiReflPbrHitGraphHandles, KernelError> {
  const imp = (tag: string, pick: () => BufferId) =>
    builder.importBuffer(`${name}.refl.${tag}`, (f) => {
      ensureFrameResources(f);
      return (pick() || dummyBuf) as BufferId;
    });
  const ctrl = imp('pbrHitCtrl', () => bufs.ctrl);
  if (!ctrl.ok) return ctrl;
  const indirectArgs = imp('pbrHitIndirect', () => bufs.indirectArgs);
  if (!indirectArgs.ok) return indirectArgs;
  const queue = imp('pbrHitQueue', () => bufs.queue);
  if (!queue.ok) return queue;
  const sortedIndices = imp('pbrSortedIndices', () => bufs.sortedIndices);
  if (!sortedIndices.ok) return sortedIndices;
  return ok({
    ctrl: ctrl.value,
    indirectArgs: indirectArgs.value,
    queue: queue.value,
    sortedIndices: sortedIndices.value,
  });
}

export interface DynamicGiReflPbrHitPassContext {
  readonly isHitLightingActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly shaders: DynamicGiReflPbrHitShaders;
  readonly bufs: DynamicGiReflPbrHitBuffers;
  readonly graphBufs: DynamicGiReflPbrHitGraphHandles;
}

export interface DynamicGiReflScreenColorHandles {
  readonly depthView: KernelGraphTextureViewHandle;
  readonly hzb: KernelGraphTextureHandle;
  readonly normal: KernelGraphTextureHandle;
  readonly prevSceneColor: KernelGraphTextureHandle;
  readonly giGeomRead: KernelGraphTextureHandle;
  readonly sceneVelocity: KernelGraphTextureHandle;
}

export interface DynamicGiReflFarFieldPassContext {
  readonly shaders: {
    readonly clearFfCtrl: ShaderProgramId;
    readonly setupFfIndirect: ShaderProgramId;
    readonly traceScOnly: ShaderProgramId;
    readonly traceFarFieldSc: ShaderProgramId;
    readonly traceFarField: ShaderProgramId;
  };
  readonly bufs: {
    readonly ffCtrl: BufferId;
    readonly ffIndirectArgs: BufferId;
    readonly ffRays: BufferId;
  };
  readonly graphBufs: {
    readonly ffCtrl: KernelGraphBufferHandle;
    readonly ffIndirectArgs: KernelGraphBufferHandle;
    readonly ffRays: KernelGraphBufferHandle;
  };
}

export type DynamicGiCloudShadowBinder = (
  frame: KernelStandardPipelineFrame,
  b: BindingSetBuilder,
  texSlot: number,
) => void;

export interface DynamicGiReflHwrtPassSpec {
  readonly prefix: string;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly isFarFieldEnabled?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly getUbo: (
    frame: KernelStandardPipelineFrame,
    res: {
      readonly writeUniform: (bytes: Uint8Array) => {
        readonly offset: number;
        readonly length: number;
      };
    },
  ) => { readonly offset: number; readonly length: number };
  readonly reflTraceHwrtShader: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly rcFinalIrr: KernelGraphTextureHandle;
  readonly rcFinalRad?: KernelGraphTextureHandle | undefined;
  readonly rcOcc: KernelGraphTextureHandle;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly reflCtrl: KernelGraphBufferHandle;
  readonly reflHwrtRays: KernelGraphBufferHandle;
  readonly reflIndirectArgs: KernelGraphBufferHandle;
  readonly rcUbo: KernelGraphBufferHandle;
  readonly rcIndir: KernelGraphBufferHandle;
  readonly rcMeta: KernelGraphBufferHandle;
  readonly scUpdateCtx: KernelGraphBufferHandle;
  readonly wlgBuf: KernelGraphBufferHandle;
  readonly customHitWriteBufs?: readonly KernelGraphBufferHandle[] | undefined;
  readonly getBuffers: (frame: KernelStandardPipelineFrame) => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly customCtrl: BufferId;
    readonly customHits: BufferId;
  };
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly bindCloudShadow?: DynamicGiCloudShadowBinder | undefined;
  readonly pbrHit?: DynamicGiReflPbrHitPassContext | undefined;
  readonly farField?: DynamicGiReflFarFieldPassContext | undefined;
  readonly screenColor?: DynamicGiReflScreenColorHandles | undefined;
}

type PrepareResLike = {
  readonly beginBindingSet: () => BindingSetBuilder;
  readonly bindTexture: (
    b: BindingSetBuilder,
    slot: number,
    handle: KernelGraphTextureHandle | KernelGraphTextureViewHandle,
  ) => void;
  readonly bindSceneTlas: (b: BindingSetBuilder, slot: number) => void;
  readonly bindSceneRtInstances: (b: BindingSetBuilder, slot: number) => void;
  readonly bindSceneRtTriangles: (b: BindingSetBuilder, slot: number) => void;
  readonly bindSceneRtTexTable: (b: BindingSetBuilder, slot: number) => void;
  readonly bindSceneLights: (b: BindingSetBuilder, slot: number) => void;
  readonly bindSceneLightTree: (b: BindingSetBuilder, slot: number) => void;
  readonly writeUniform: (bytes: Uint8Array) => {
    readonly offset: number;
    readonly length: number;
  };
};

function bindCloudShadowSlot(
  spec: DynamicGiReflHwrtPassSpec,
  frame: KernelStandardPipelineFrame,
  b: BindingSetBuilder,
): void {
  if (spec.bindCloudShadow !== undefined) {
    spec.bindCloudShadow(frame, b, 51);
    return;
  }
  const cs = (frame as { readonly cloudShadow?: KernelStandardCloudShadow | undefined })
    .cloudShadow;
  b.bindTextureView(51, cs?.texture ?? frame.defaultWhiteTexture, { dimension: '2d' });
}

function bindScreenColorSlots(
  sc: DynamicGiReflScreenColorHandles,
  b: BindingSetBuilder,
  res: PrepareResLike,
  includeHzb: boolean,
): void {
  res.bindTexture(b, 45, sc.depthView);
  if (includeHzb) res.bindTexture(b, 46, sc.hzb);
  res.bindTexture(b, 47, sc.normal);
  res.bindTexture(b, 48, sc.prevSceneColor);
  res.bindTexture(b, 49, sc.giGeomRead);
  res.bindTexture(b, 50, sc.sceneVelocity);
}

function bindCommonScAtlas(b: BindingSetBuilder, includeFeedback: boolean): void {
  b.bindSceneScMeshCards(18);
  b.bindSceneScCards(19);
  b.bindSceneScPageTable(20);
  b.bindSceneScDepthAtlas(21);
  b.bindSceneScFinalAtlas(22);
  if (includeFeedback) b.bindSceneScFeedbackRaw(24);
}

function bindReflHwrtPrimarySet(
  spec: DynamicGiReflHwrtPassSpec,
  frame: KernelStandardPipelineFrame,
  res: PrepareResLike,
): { readonly bg: BindingSetId; readonly shader: ShaderProgramId } {
  const { pbrHit, farField, screenColor } = spec;
  const bufs = spec.getBuffers(frame);
  const u = spec.getUbo(frame, res);
  const useStage1 =
    pbrHit?.isHitLightingActive(frame) === true &&
    pbrHit.bufs.ctrl !== 0 &&
    pbrHit.bufs.queue !== 0 &&
    farField !== undefined &&
    farField.bufs.ffCtrl !== 0 &&
    farField.bufs.ffRays !== 0 &&
    screenColor !== undefined;
  const useScOnly =
    !useStage1 &&
    pbrHit?.isHitLightingActive(frame) !== true &&
    farField !== undefined &&
    farField.bufs.ffCtrl !== 0 &&
    farField.bufs.ffRays !== 0 &&
    screenColor !== undefined;
  const b = res.beginBindingSet();
  b.bindUniformSlice(0, u.offset, u.length);
  res.bindSceneTlas(b, 1);
  res.bindSceneRtInstances(b, 2);
  res.bindSceneRtTriangles(b, 3);
  b.bindBuffer(4, bufs.reflCtrl, 0);
  b.bindBuffer(5, bufs.reflHwrtRays, 0);
  b.bindSampler(11, spec.linearSampler);
  res.bindTexture(b, 12, spec.reflRaw);
  b.bindTextureView(17, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
    dimension: 'cube',
    baseArrayLayer: 0,
  });
  bindCommonScAtlas(b, true);

  const rcFinalRad = spec.rcFinalRad ?? spec.rcFinalIrr;
  if (useScOnly) {
    b.bindBuffer(6, bufs.rcUbo, 0);
    b.bindBuffer(7, bufs.rcIndir, 0);
    b.bindBuffer(8, bufs.rcMeta, 0);
    res.bindTexture(b, 9, spec.rcFinalIrr);
    res.bindTexture(b, 10, spec.rcOcc);
    res.bindSceneRtTexTable(b, 13);
    res.bindTexture(b, 16, rcFinalRad);
    b.bindSampler(23, spec.repeatSampler);
    b.bindBuffer(41, farField.bufs.ffCtrl, 0);
    b.bindBuffer(42, farField.bufs.ffRays, 0);
    bindScreenColorSlots(screenColor, b, res, true);
    return { bg: b.finish(), shader: farField.shaders.traceScOnly };
  }
  if (useStage1) {
    b.bindBuffer(6, bufs.rcUbo, 0);
    b.bindBuffer(7, bufs.rcIndir, 0);
    b.bindBuffer(8, bufs.rcMeta, 0);
    res.bindTexture(b, 10, spec.rcOcc);
    res.bindSceneRtTexTable(b, 13);
    res.bindTexture(b, 16, rcFinalRad);
    b.bindSampler(23, spec.repeatSampler);
    b.bindBuffer(28, bufs.customCtrl, 0);
    b.bindBuffer(29, bufs.customHits, 0);
    b.bindBuffer(37, pbrHit.bufs.ctrl, 0);
    b.bindBuffer(38, pbrHit.bufs.queue, 0);
    b.bindBuffer(41, farField.bufs.ffCtrl, 0);
    b.bindBuffer(42, farField.bufs.ffRays, 0);
    bindScreenColorSlots(screenColor, b, res, true);
    return { bg: b.finish(), shader: pbrHit.shaders.traceStage1 };
  }
  b.bindBuffer(6, bufs.rcUbo, 0);
  b.bindBuffer(7, bufs.rcIndir, 0);
  b.bindBuffer(8, bufs.rcMeta, 0);
  res.bindTexture(b, 9, spec.rcFinalIrr);
  res.bindTexture(b, 10, spec.rcOcc);
  res.bindSceneRtTexTable(b, 13);
  res.bindSceneLights(b, 14);
  res.bindSceneLightTree(b, 15);
  res.bindTexture(b, 16, rcFinalRad);
  b.bindSampler(23, spec.repeatSampler);
  b.bindBuffer(25, bufs.wlg, 0);
  b.bindSceneFarFieldTlas(26);
  b.bindSceneFarFieldRtInstances(27);
  b.bindBuffer(28, bufs.customCtrl, 0);
  b.bindBuffer(29, bufs.customHits, 0);
  spec.bindLightMods(frame, b, 30);
  b.bindSceneScIndirectAtlas(36);
  bindCloudShadowSlot(spec, frame, b);
  return { bg: b.finish(), shader: spec.reflTraceHwrtShader };
}

function addReflFarFieldCompactedPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: DynamicGiReflHwrtPassSpec,
  farField: DynamicGiReflFarFieldPassContext,
  screenColor: DynamicGiReflScreenColorHandles,
  isFfActive: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  const { prefix, pbrHit } = spec;
  let ffIndBg: BindingSetId | 0 = 0;
  const pFfInd = builder.addComputePass(`${prefix}.refl-ff-setup-indirect`, {
    when: isFfActive,
    bufferReads: [farField.graphBufs.ffCtrl],
    bufferWrites: [farField.graphBufs.ffIndirectArgs],
    prepare(_frame, res) {
      if (farField.bufs.ffCtrl === 0 || farField.bufs.ffIndirectArgs === 0) {
        ffIndBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, farField.bufs.ffCtrl, 0);
      b.bindBuffer(1, farField.bufs.ffIndirectArgs, 0);
      ffIndBg = b.finish();
    },
    encode(pass) {
      if (ffIndBg !== 0) pass.dispatch(farField.shaders.setupFfIndirect, ffIndBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pFfInd.ok) return pFfInd;

  let ffTraceBg: BindingSetId | 0 = 0;
  let ffTraceShader: ShaderProgramId = farField.shaders.traceFarFieldSc;
  const ffTexR: (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[] = [
    screenColor.depthView,
    screenColor.normal,
    screenColor.prevSceneColor,
    screenColor.giGeomRead,
    screenColor.sceneVelocity,
    ...(spec.atmoIblCube !== undefined ? [spec.atmoIblCube] : []),
  ];
  const ffBufW: KernelGraphBufferHandle[] =
    pbrHit !== undefined ? [pbrHit.graphBufs.ctrl, pbrHit.graphBufs.queue] : [];
  return builder.addComputePass(`${prefix}.refl-trace-far-field`, {
    when: isFfActive,
    textureReads: ffTexR as KernelGraphTextureHandle[],
    bufferReads: [
      spec.reflHwrtRays,
      farField.graphBufs.ffRays,
      farField.graphBufs.ffIndirectArgs,
      spec.scUpdateCtx,
    ],
    ...(ffBufW.length > 0 ? { bufferWrites: ffBufW } : {}),
    textureWrites: [spec.reflRaw],
    prepare(frame, res) {
      if (farField.bufs.ffRays === 0 || farField.bufs.ffIndirectArgs === 0) {
        ffTraceBg = 0;
        return;
      }
      const useHl =
        pbrHit?.isHitLightingActive(frame) === true &&
        pbrHit.bufs.ctrl !== 0 &&
        pbrHit.bufs.queue !== 0;
      const bufs = spec.getBuffers(frame);
      const u = spec.getUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindSceneRtTriangles(b, 3);
      b.bindBuffer(5, bufs.reflHwrtRays, 0);
      b.bindSampler(11, spec.linearSampler);
      res.bindTexture(b, 12, spec.reflRaw);
      b.bindTextureView(17, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      bindCommonScAtlas(b, false);
      b.bindSceneFarFieldTlas(26);
      b.bindSceneFarFieldRtInstances(27);
      b.bindBuffer(43, farField.bufs.ffRays, 0);
      b.bindBuffer(44, farField.bufs.ffIndirectArgs, 0);
      bindScreenColorSlots(screenColor, b, res as unknown as PrepareResLike, false);
      if (useHl) {
        b.bindBuffer(37, pbrHit.bufs.ctrl, 0);
        b.bindBuffer(38, pbrHit.bufs.queue, 0);
        ffTraceShader = farField.shaders.traceFarField;
      } else {
        ffTraceShader = farField.shaders.traceFarFieldSc;
      }
      ffTraceBg = b.finish();
    },
    encode(pass) {
      if (ffTraceBg !== 0 && farField.bufs.ffIndirectArgs !== 0) {
        pass.dispatchIndirect(ffTraceShader, ffTraceBg, farField.bufs.ffIndirectArgs, 0);
      }
    },
  });
}

function addReflPbrBucketSortAndShadePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: DynamicGiReflHwrtPassSpec,
  pbrHit: DynamicGiReflPbrHitPassContext,
  isPbrActive: (frame: KernelStandardPipelineFrame) => boolean,
  hwrtTexR: readonly KernelGraphTextureHandle[],
): Result<void, KernelError> {
  const { prefix } = spec;
  let countBg: BindingSetId | 0 = 0;
  const pCount = builder.addComputePass(`${prefix}.refl-pbr-hit-count`, {
    when: isPbrActive,
    bufferReads: [pbrHit.graphBufs.ctrl],
    bufferWrites: [pbrHit.graphBufs.indirectArgs],
    prepare(_frame, res) {
      if (pbrHit.bufs.ctrl === 0 || pbrHit.bufs.indirectArgs === 0) {
        countBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, pbrHit.bufs.ctrl, 0);
      b.bindBuffer(1, pbrHit.bufs.indirectArgs, 0);
      countBg = b.finish();
    },
    encode(pass) {
      if (countBg !== 0) pass.dispatch(pbrHit.shaders.setupIndirect, countBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pCount.ok) return pCount;

  let sortBg: BindingSetId | 0 = 0;
  const pSort = builder.addComputePass(`${prefix}.refl-pbr-hit-sort`, {
    when: isPbrActive,
    bufferReads: [pbrHit.graphBufs.indirectArgs, pbrHit.graphBufs.queue],
    bufferWrites: [pbrHit.graphBufs.sortedIndices],
    prepare(_frame, res) {
      if (
        pbrHit.bufs.indirectArgs === 0 ||
        pbrHit.bufs.queue === 0 ||
        pbrHit.bufs.sortedIndices === 0
      ) {
        sortBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, pbrHit.bufs.indirectArgs, 0);
      b.bindBuffer(1, pbrHit.bufs.queue, 0);
      b.bindBuffer(2, pbrHit.bufs.sortedIndices, 0);
      sortBg = b.finish();
    },
    encode(pass) {
      if (sortBg !== 0 && pbrHit.bufs.indirectArgs !== 0) {
        pass.dispatchIndirect(pbrHit.shaders.pbrHitScatter, sortBg, pbrHit.bufs.indirectArgs, 16);
      }
    },
  });
  if (!pSort.ok) return pSort;

  let shadeBg: BindingSetId | 0 = 0;
  return builder.addComputePass(`${prefix}.refl-pbr-hit-shade`, {
    when: isPbrActive,
    textureReads: [...hwrtTexR],
    bufferReads: [
      spec.reflHwrtRays,
      pbrHit.graphBufs.queue,
      pbrHit.graphBufs.indirectArgs,
      pbrHit.graphBufs.sortedIndices,
      spec.rcUbo,
      spec.rcIndir,
      spec.rcMeta,
      spec.scUpdateCtx,
      spec.wlgBuf,
    ],
    textureWrites: [spec.reflRaw],
    prepare(frame, res) {
      const bufs = spec.getBuffers(frame);
      if (
        bufs.reflHwrtRays === 0 ||
        pbrHit.bufs.queue === 0 ||
        pbrHit.bufs.indirectArgs === 0 ||
        pbrHit.bufs.sortedIndices === 0
      ) {
        shadeBg = 0;
        return;
      }
      const u = spec.getUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindSceneTlas(b, 1);
      res.bindSceneRtInstances(b, 2);
      res.bindSceneRtTriangles(b, 3);
      b.bindBuffer(5, bufs.reflHwrtRays, 0);
      b.bindBuffer(6, bufs.rcUbo, 0);
      b.bindBuffer(7, bufs.rcIndir, 0);
      b.bindBuffer(8, bufs.rcMeta, 0);
      res.bindTexture(b, 9, spec.rcFinalIrr);
      res.bindTexture(b, 10, spec.rcOcc);
      b.bindSampler(11, spec.linearSampler);
      res.bindTexture(b, 12, spec.reflRaw);
      res.bindSceneRtTexTable(b, 13);
      res.bindSceneLights(b, 14);
      res.bindSceneLightTree(b, 15);
      b.bindTextureView(17, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      bindCommonScAtlas(b, false);
      b.bindSampler(23, spec.repeatSampler);
      b.bindBuffer(25, bufs.wlg, 0);
      b.bindSceneFarFieldTlas(26);
      b.bindSceneFarFieldRtInstances(27);
      spec.bindLightMods(frame, b, 30);
      b.bindSceneScIndirectAtlas(36);
      b.bindBuffer(38, pbrHit.bufs.queue, 0);
      b.bindBuffer(39, pbrHit.bufs.indirectArgs, 0);
      b.bindBuffer(40, pbrHit.bufs.sortedIndices, 0);
      bindCloudShadowSlot(spec, frame, b);
      shadeBg = b.finish();
    },
    encode(pass) {
      if (shadeBg !== 0 && pbrHit.bufs.indirectArgs !== 0) {
        pass.dispatchIndirect(pbrHit.shaders.shadeStage2, shadeBg, pbrHit.bufs.indirectArgs, 0);
      }
    },
  });
}

/**
 * Installs reflection HWRT trace with:
 * - Pure Surface-Cache lightweight pass (`cs_main_sc_only`) when Hit Lighting is inactive
 * - Separate compacted Far-Field indirect pass (`refl-ff-clear -> refl-ff-setup-indirect -> refl-trace-far-field`)
 * - two-stage Material-Sorted (1-pass local 128-bin) Standard PBR Hit Lighting
 *   (`refl-pbr-hit-clear -> stage1 -> refl-pbr-hit-count -> refl-pbr-hit-sort -> refl-pbr-hit-shade`)
 */
export function addDynamicGiReflHwrtAndPbrHitPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: DynamicGiReflHwrtPassSpec,
): Result<void, KernelError> {
  const { prefix, isActive, pbrHit, farField, screenColor } = spec;
  const isPbrActive = (frame: KernelStandardPipelineFrame) =>
    pbrHit !== undefined && isActive(frame) && pbrHit.isHitLightingActive(frame);
  const isFfActive = (frame: KernelStandardPipelineFrame) =>
    isActive(frame) && (spec.isFarFieldEnabled?.(frame) ?? true);

  if (pbrHit !== undefined) {
    let pbrClearBg: BindingSetId | 0 = 0;
    const pClear = builder.addComputePass(`${prefix}.refl-pbr-hit-clear`, {
      when: isPbrActive,
      bufferReads: [pbrHit.graphBufs.queue],
      bufferWrites: [pbrHit.graphBufs.ctrl],
      prepare(_frame, res) {
        if (pbrHit.bufs.ctrl === 0 || pbrHit.bufs.queue === 0) {
          pbrClearBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, pbrHit.bufs.ctrl, 0);
        b.bindBuffer(1, pbrHit.bufs.queue, 0);
        pbrClearBg = b.finish();
      },
      encode(pass) {
        if (pbrClearBg !== 0) pass.dispatch(pbrHit.shaders.clearCtrl, pbrClearBg, 0, 0, 1, 1, 1);
      },
    });
    if (!pClear.ok) return pClear;
  }

  const hasCompactedFf = farField !== undefined && screenColor !== undefined;
  if (hasCompactedFf) {
    let ffClearBg: BindingSetId | 0 = 0;
    const pFfClear = builder.addComputePass(`${prefix}.refl-ff-clear`, {
      when: isFfActive,
      bufferReads: [farField.graphBufs.ffRays],
      bufferWrites: [farField.graphBufs.ffCtrl],
      prepare(_frame, res) {
        if (farField.bufs.ffCtrl === 0 || farField.bufs.ffRays === 0) {
          ffClearBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, farField.bufs.ffCtrl, 0);
        b.bindBuffer(1, farField.bufs.ffRays, 0);
        ffClearBg = b.finish();
      },
      encode(pass) {
        if (ffClearBg !== 0) pass.dispatch(farField.shaders.clearFfCtrl, ffClearBg, 0, 0, 1, 1, 1);
      },
    });
    if (!pFfClear.ok) return pFfClear;
  }

  let hwrtBg: BindingSetId | 0 = 0;
  let hwrtShader: ShaderProgramId = spec.reflTraceHwrtShader;
  const hwrtTexR: KernelGraphTextureHandle[] = [
    spec.rcFinalIrr,
    ...(spec.rcFinalRad !== undefined ? [spec.rcFinalRad] : []),
    spec.rcOcc,
    ...(spec.atmoIblCube !== undefined ? [spec.atmoIblCube] : []),
    ...(spec.lightFunctionAtlas !== undefined ? [spec.lightFunctionAtlas] : []),
    ...(spec.cloudShadowMap !== undefined ? [spec.cloudShadowMap] : []),
  ];
  const primaryTexR: (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[] = [
    ...hwrtTexR,
    ...(screenColor !== undefined
      ? [
          screenColor.depthView,
          screenColor.hzb,
          screenColor.normal,
          screenColor.prevSceneColor,
          screenColor.giGeomRead,
          screenColor.sceneVelocity,
        ]
      : []),
  ];
  const hwrtBufW: KernelGraphBufferHandle[] = [
    ...(spec.customHitWriteBufs ?? []),
    ...(pbrHit !== undefined ? [pbrHit.graphBufs.ctrl, pbrHit.graphBufs.queue] : []),
    ...(hasCompactedFf ? [farField.graphBufs.ffCtrl, farField.graphBufs.ffRays] : []),
  ];
  const pHwrt = builder.addComputePass(`${prefix}.refl-trace-hwrt`, {
    when: isActive,
    textureReads: primaryTexR as KernelGraphTextureHandle[],
    bufferReads: [
      spec.reflCtrl,
      spec.reflHwrtRays,
      spec.reflIndirectArgs,
      spec.rcUbo,
      spec.rcIndir,
      spec.rcMeta,
      spec.scUpdateCtx,
      spec.wlgBuf,
    ],
    ...(hwrtBufW.length > 0 ? { bufferWrites: hwrtBufW } : {}),
    textureWrites: [spec.reflRaw],
    prepare(frame, res) {
      const bound = bindReflHwrtPrimarySet(spec, frame, res as unknown as PrepareResLike);
      hwrtBg = bound.bg;
      hwrtShader = bound.shader;
    },
    encode(pass, frame) {
      const ind = spec.getBuffers(frame).reflIndirectArgs;
      if (hwrtBg !== 0 && ind !== 0) {
        pass.dispatchIndirect(hwrtShader, hwrtBg, ind, 0);
      }
    },
  });
  if (!pHwrt.ok) return pHwrt;

  if (hasCompactedFf) {
    const pFf = addReflFarFieldCompactedPasses(builder, spec, farField, screenColor, isFfActive);
    if (!pFf.ok) return pFf;
  }

  if (pbrHit !== undefined) {
    return addReflPbrBucketSortAndShadePasses(builder, spec, pbrHit, isPbrActive, hwrtTexR);
  }
  return ok(undefined);
}

export const WGSL_DYNAMIC_GI_REFL_CLEAR_TRACE_TILES = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_clear_trace_tiles: array<u32>;
@group(0) @binding(1) var out_refl_raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var out_refl_ray: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (wid.x >= arrayLength(&s_clear_trace_tiles)) {
    return;
  }
  let packed = s_clear_trace_tiles[wid.x];
  let tile_xy = vec2<i32>(i32(packed & 0xffffu), i32(packed >> 16u));
  let tp = tile_xy * 8 + vec2<i32>(lid.xy);
  let dims = vec2<i32>(textureDimensions(out_refl_raw));
  if (tp.x >= dims.x || tp.y >= dims.y) {
    return;
  }
  textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
}
`;

export const WGSL_DYNAMIC_GI_REFL_CLEAR_EMPTY_TILES = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_clear_tiles: array<u32>;
@group(0) @binding(1) var out_refl_resolved: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var out_refl_hist: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var out_refl_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var out_refl_filt: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (wid.x >= arrayLength(&s_clear_tiles)) {
    return;
  }
  let packed = s_clear_tiles[wid.x];
  let tile_xy = vec2<i32>(i32(packed & 0xffffu), i32(packed >> 16u));
  let p = tile_xy * 8 + vec2<i32>(lid.xy);
  let dims = vec2<i32>(textureDimensions(out_refl_resolved));
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_meta, p, vec4<f32>(0.0));
  textureStore(out_refl_filt, p, vec4<f32>(0.0, 0.0, 0.0, -1.0));
}
`;

export function computeReflTraceExtent(
  rw: number,
  rh: number,
  downsampleFactor: DynamicGiReflectionDownsampleFactor,
): {
  readonly traceW: number;
  readonly traceH: number;
  readonly maxReflRays: number;
} {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  const traceW = downsampleFactor === 1 ? safeW : Math.max(1, (safeW + 1) >>> 1);
  const traceH = downsampleFactor === 1 ? safeH : Math.max(1, (safeH + 1) >>> 1);
  return { traceW, traceH, maxReflRays: Math.max(1, traceW * traceH) };
}

export function computeReflTileCounts(
  rw: number,
  rh: number,
): {
  readonly resolveTilesX: number;
  readonly resolveTilesY: number;
  readonly traceTiles2x2X: number;
  readonly traceTiles2x2Y: number;
} {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  const resolveTilesX = Math.ceil(safeW / 8);
  const resolveTilesY = Math.ceil(safeH / 8);
  const traceTiles2x2X = Math.ceil(resolveTilesX / 2);
  const traceTiles2x2Y = Math.ceil(resolveTilesY / 2);
  return { resolveTilesX, resolveTilesY, traceTiles2x2X, traceTiles2x2Y };
}

export interface DynamicGiReflTileShaders {
  readonly initIndirect: ShaderProgramId;
  readonly classifyTiles: ShaderProgramId;
  readonly classifyTraceTiles2x2: ShaderProgramId;
  readonly clearUnusedTraceTiles: ShaderProgramId;
  readonly clearEmptyTiles: ShaderProgramId;
  readonly reflTraceTiled: ShaderProgramId;
  readonly reflSetupIndirect: ShaderProgramId;
  readonly reflResolveTiled: ShaderProgramId;
  readonly reflDenoiseTiled: ShaderProgramId;
  readonly reflSpatialTiled: ShaderProgramId;
  readonly clearFfCtrl: ShaderProgramId;
  readonly setupFfIndirect: ShaderProgramId;
  readonly traceScOnly: ShaderProgramId;
  readonly traceFarFieldSc: ShaderProgramId;
  readonly traceFarField: ShaderProgramId;
}

export function registerDynamicGiReflTileShaders(
  assets: KernelAssetApi,
  name: string,
): Result<DynamicGiReflTileShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const reg = (code: string, entry: string, tag: string) => {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      label: `${name}.reflTile.${tag}`,
    });
    if (r.ok) created.push(r.value);
    else cleanup();
    return r;
  };

  const specs = [
    ['initIndirect', WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES, 'cs_init_indirect', 'init'],
    ['classifyTiles', WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES, 'cs_classify_tiles', 'classify'],
    [
      'classifyTraceTiles2x2',
      WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES,
      'cs_classify_trace_tiles_2x2',
      'classify2x2',
    ],
    ['clearUnusedTraceTiles', WGSL_DYNAMIC_GI_REFL_CLEAR_TRACE_TILES, 'cs_main', 'clearTrace'],
    ['clearEmptyTiles', WGSL_DYNAMIC_GI_REFL_CLEAR_EMPTY_TILES, 'cs_main', 'clearEmpty'],
    ['reflTraceTiled', WGSL_DYNAMIC_GI_REFL_TRACE_V2, 'cs_main_tiled', 'traceTiled'],
    ['reflSetupIndirect', WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT, 'cs_main_refl', 'setupIndirect'],
    ['reflResolveTiled', WGSL_DYNAMIC_GI_REFL_RESOLVE, 'cs_main_tiled', 'resolveTiled'],
    ['reflDenoiseTiled', WGSL_DYNAMIC_GI_REFL_DENOISE, 'cs_main_tiled', 'denoiseTiled'],
    ['reflSpatialTiled', WGSL_DYNAMIC_GI_REFL_SPATIAL, 'cs_main_tiled', 'spatialTiled'],
    ['clearFfCtrl', WGSL_DYNAMIC_GI_REFL_FF_CLEAR, 'cs_main', 'clearFfCtrl'],
    ['setupFfIndirect', WGSL_DYNAMIC_GI_REFL_FF_SETUP_INDIRECT, 'cs_main', 'setupFfIndirect'],
    ['traceScOnly', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'cs_main_sc_only', 'traceScOnly'],
    ['traceFarFieldSc', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'cs_trace_far_field_sc', 'traceFfSc'],
    ['traceFarField', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'cs_trace_far_field', 'traceFfHl'],
  ] as const;

  const out: Record<string, ShaderProgramId> = {};
  for (const [key, code, entry, tag] of specs) {
    const r = reg(code, entry, tag);
    if (!r.ok) return r;
    out[key] = r.value;
  }
  return ok(out as unknown as DynamicGiReflTileShaders);
}

export function destroyDynamicGiReflTileShaders(
  assets: KernelAssetApi,
  shaders: DynamicGiReflTileShaders,
): void {
  assets.destroyShaderProgram(shaders.initIndirect);
  assets.destroyShaderProgram(shaders.classifyTiles);
  assets.destroyShaderProgram(shaders.classifyTraceTiles2x2);
  assets.destroyShaderProgram(shaders.clearUnusedTraceTiles);
  assets.destroyShaderProgram(shaders.clearEmptyTiles);
  assets.destroyShaderProgram(shaders.reflTraceTiled);
  assets.destroyShaderProgram(shaders.reflSetupIndirect);
  assets.destroyShaderProgram(shaders.reflResolveTiled);
  assets.destroyShaderProgram(shaders.reflDenoiseTiled);
  assets.destroyShaderProgram(shaders.reflSpatialTiled);
  assets.destroyShaderProgram(shaders.clearFfCtrl);
  assets.destroyShaderProgram(shaders.setupFfIndirect);
  assets.destroyShaderProgram(shaders.traceScOnly);
  assets.destroyShaderProgram(shaders.traceFarFieldSc);
  assets.destroyShaderProgram(shaders.traceFarField);
}

export type DynamicGiReflTileBufferKey =
  | 'activeTileArgs'
  | 'activeTiles'
  | 'clearTileArgs'
  | 'clearTiles'
  | 'tileMask'
  | 'traceTileArgs'
  | 'traceTiles'
  | 'clearTraceTileArgs'
  | 'clearTraceTiles'
  | 'ffCtrl'
  | 'ffIndirectArgs'
  | 'ffRays';

const TILE_BUF_KEYS: readonly DynamicGiReflTileBufferKey[] = [
  'activeTileArgs',
  'activeTiles',
  'clearTileArgs',
  'clearTiles',
  'tileMask',
  'traceTileArgs',
  'traceTiles',
  'clearTraceTileArgs',
  'clearTraceTiles',
  'ffCtrl',
  'ffIndirectArgs',
  'ffRays',
];

export interface DynamicGiReflTileBuffers {
  rw: number;
  rh: number;
  activeTileArgs: BufferId;
  activeTiles: BufferId;
  clearTileArgs: BufferId;
  clearTiles: BufferId;
  tileMask: BufferId;
  traceTileArgs: BufferId;
  traceTiles: BufferId;
  clearTraceTileArgs: BufferId;
  clearTraceTiles: BufferId;
  ffCtrl: BufferId;
  ffIndirectArgs: BufferId;
  ffRays: BufferId;
}

export type DynamicGiReflTileGraphHandles = Readonly<
  Record<DynamicGiReflTileBufferKey, KernelGraphBufferHandle>
>;

export function createDynamicGiReflTileBuffers(): DynamicGiReflTileBuffers {
  const z = 0 as BufferId;
  return {
    rw: 0,
    rh: 0,
    activeTileArgs: z,
    activeTiles: z,
    clearTileArgs: z,
    clearTiles: z,
    tileMask: z,
    traceTileArgs: z,
    traceTiles: z,
    clearTraceTileArgs: z,
    clearTraceTiles: z,
    ffCtrl: z,
    ffIndirectArgs: z,
    ffRays: z,
  };
}

export function destroyDynamicGiReflTileBuffers(
  assets: KernelAssetApi,
  bufs: DynamicGiReflTileBuffers,
): void {
  const z = 0 as BufferId;
  for (const k of TILE_BUF_KEYS) {
    if (bufs[k] !== 0) assets.destroyBuffer(bufs[k]);
    bufs[k] = z;
  }
  bufs.rw = 0;
  bufs.rh = 0;
}

export function ensureDynamicGiReflTileBuffers(
  assets: KernelAssetApi,
  name: string,
  bufs: DynamicGiReflTileBuffers,
  rw: number,
  rh: number,
): boolean {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  if (bufs.rw === safeW && bufs.rh === safeH && bufs.activeTiles !== 0 && bufs.ffRays !== 0) {
    return true;
  }
  destroyDynamicGiReflTileBuffers(assets, bufs);
  const { resolveTilesX, resolveTilesY, traceTiles2x2X, traceTiles2x2Y } = computeReflTileCounts(
    safeW,
    safeH,
  );
  const numResolveTiles = Math.max(1, resolveTilesX * resolveTilesY);
  const numTraceTiles = Math.max(1, traceTiles2x2X * traceTiles2x2Y);
  const maxFfRays = Math.max(64, safeW * safeH);
  const specs: readonly (readonly [DynamicGiReflTileBufferKey, number, number])[] = [
    ['activeTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['activeTiles', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['clearTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['clearTiles', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['tileMask', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['traceTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['traceTiles', numTraceTiles * 4, STORAGE_BUF_USAGE],
    ['clearTraceTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['clearTraceTiles', numTraceTiles * 4, STORAGE_BUF_USAGE],
    ['ffCtrl', 16, STORAGE_BUF_USAGE],
    ['ffIndirectArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['ffRays', maxFfRays * 4, STORAGE_BUF_USAGE],
  ];
  for (const [k, size, usage] of specs) {
    const r = assets.createBuffer({ size: Math.max(16, size), usage, label: `${name}.refl.${k}` });
    if (!r.ok) {
      destroyDynamicGiReflTileBuffers(assets, bufs);
      return false;
    }
    bufs[k] = r.value;
  }
  bufs.rw = safeW;
  bufs.rh = safeH;
  return true;
}

export function importDynamicGiReflTileHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  bufs: DynamicGiReflTileBuffers,
  dummyBuf: BufferId,
): Result<DynamicGiReflTileGraphHandles, KernelError> {
  const out = {} as Record<DynamicGiReflTileBufferKey, KernelGraphBufferHandle>;
  for (const k of TILE_BUF_KEYS) {
    const r = builder.importBuffer(`${name}.refl.${k}`, (f) => {
      ensureFrameResources(f);
      return (bufs[k] || dummyBuf) as BufferId;
    });
    if (!r.ok) return r;
    out[k] = r.value;
  }
  return ok(out);
}

export interface DynamicGiTiledReflectionPassContext {
  readonly name: string;
  readonly isReflActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly isFarFieldEnabled?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly getDownsampleFactor: () => DynamicGiReflectionDownsampleFactor;
  readonly isCustomHitActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getRenderDims: (frame: KernelStandardPipelineFrame) => {
    readonly rw: number;
    readonly rh: number;
  };
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly tileShaders: DynamicGiReflTileShaders;
  readonly reflTraceHwrtShader: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly tileBufs: DynamicGiReflTileBuffers;
  readonly tileGraphBufs: DynamicGiReflTileGraphHandles;
  readonly handles: {
    readonly depthView: KernelGraphTextureViewHandle;
    readonly hzb: KernelGraphTextureHandle;
    readonly gbufNormal: KernelGraphTextureHandle;
    readonly gbufMetalRough: KernelGraphTextureHandle;
    readonly gbufDiffuse: KernelGraphTextureHandle;
    readonly shadingAux: KernelGraphTextureHandle;
    readonly srcColor: KernelGraphTextureHandle;
    readonly prevSceneColor?: KernelGraphTextureHandle | undefined;
    readonly giRead: KernelGraphTextureHandle;
    readonly giGeomRead: KernelGraphTextureHandle;
    readonly sceneVelocity: KernelGraphTextureHandle;
    readonly dummyReflRead: KernelGraphTextureHandle;
    readonly rcFinalIrr: KernelGraphTextureHandle;
    readonly rcFinalRad?: KernelGraphTextureHandle | undefined;
    readonly rcOcc: KernelGraphTextureHandle;
    readonly reflRaw: KernelGraphTextureHandle;
    readonly reflRay: KernelGraphTextureHandle;
    readonly reflResolved: KernelGraphTextureHandle;
    readonly reflHistRead: KernelGraphTextureHandle;
    readonly reflHistWrite: KernelGraphTextureHandle;
    readonly reflMetaRead: KernelGraphTextureHandle;
    readonly reflMetaWrite: KernelGraphTextureHandle;
    readonly reflFilt: KernelGraphTextureHandle;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndir: KernelGraphBufferHandle;
    readonly rcMeta: KernelGraphBufferHandle;
    readonly scUpdateCtx: KernelGraphBufferHandle;
    readonly wlgBuf: KernelGraphBufferHandle;
    readonly reflCtrl: KernelGraphBufferHandle;
    readonly reflHwrtRays: KernelGraphBufferHandle;
    readonly reflIndirectArgs: KernelGraphBufferHandle;
    readonly customHit: DynamicGiCustomHitGraphHandles;
    readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
    readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
    readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly customHitBufs: DynamicGiCustomHitBuffers;
  };
  readonly customHitCtx?: CustomHitPassContext | undefined;
  /** Optional two-stage Standard PBR Hit Lighting bookmark/compaction split. */
  readonly pbrHit?: DynamicGiReflPbrHitPassContext | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly bindCloudShadow?: DynamicGiCloudShadowBinder | undefined;
}

function addTileClassificationPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;

  let initBg: BindingSetId | 0 = 0;
  const pInit = builder.addComputePass(`${name}.refl-tile-init`, {
    when: isReflActive,
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.clearTileArgs,
      tgh.traceTileArgs,
      tgh.clearTraceTileArgs,
      h.reflCtrl,
    ],
    prepare(_frame, res) {
      if (tb.activeTileArgs === 0) {
        initBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(10, tb.traceTileArgs, 0);
      b.bindBuffer(12, tb.clearTraceTileArgs, 0);
      b.bindBuffer(14, ctx.getBuffers().reflCtrl, 0);
      initBg = b.finish();
    },
    encode(pass) {
      if (initBg !== 0) pass.dispatch(ts.initIndirect, initBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInit.ok) return pInit;

  let clsBg: BindingSetId | 0 = 0;
  const pClassify = builder.addComputePass(`${name}.refl-classify-tiles`, {
    when: isReflActive,
    textureReads: [h.depthView, h.gbufNormal, h.gbufMetalRough, h.shadingAux],
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.activeTiles,
      tgh.clearTileArgs,
      tgh.clearTiles,
      tgh.tileMask,
    ],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        clsBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.depthView);
      res.bindTexture(b, 2, h.gbufNormal);
      res.bindTexture(b, 3, h.gbufMetalRough);
      res.bindTexture(b, 4, h.shadingAux);
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(6, tb.activeTiles, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(8, tb.clearTiles, 0);
      b.bindBuffer(9, tb.tileMask, 0);
      clsBg = b.finish();
    },
    encode(pass, frame) {
      if (clsBg === 0) return;
      const { rw, rh } = ctx.getRenderDims(frame);
      const { resolveTilesX, resolveTilesY } = computeReflTileCounts(rw, rh);
      pass.dispatch(ts.classifyTiles, clsBg, 0, 0, resolveTilesX, resolveTilesY, 1);
    },
  });
  if (!pClassify.ok) return pClassify;

  let cls2Bg: BindingSetId | 0 = 0;
  const pClassify2x2 = builder.addComputePass(`${name}.refl-classify-trace-tiles-2x2`, {
    when: (frame) => isReflActive(frame) && ctx.getDownsampleFactor() === 2,
    bufferReads: [tgh.tileMask],
    bufferWrites: [tgh.traceTileArgs, tgh.traceTiles, tgh.clearTraceTileArgs, tgh.clearTraceTiles],
    prepare(_frame, res) {
      if (tb.traceTiles === 0) {
        cls2Bg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(9, tb.tileMask, 0);
      b.bindBuffer(10, tb.traceTileArgs, 0);
      b.bindBuffer(11, tb.traceTiles, 0);
      b.bindBuffer(12, tb.clearTraceTileArgs, 0);
      b.bindBuffer(13, tb.clearTraceTiles, 0);
      cls2Bg = b.finish();
    },
    encode(pass, frame) {
      if (cls2Bg === 0) return;
      const { rw, rh } = ctx.getRenderDims(frame);
      const { traceTiles2x2X, traceTiles2x2Y } = computeReflTileCounts(rw, rh);
      pass.dispatch(
        ts.classifyTraceTiles2x2,
        cls2Bg,
        0,
        0,
        Math.ceil(traceTiles2x2X / 8),
        Math.ceil(traceTiles2x2Y / 8),
        1,
      );
    },
  });
  return pClassify2x2.ok ? ok(undefined) : pClassify2x2;
}

function addTiledTraceAndHwrtPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;
  const prevScHandle = h.prevSceneColor ?? h.dummyReflRead;

  let clearTrBg: BindingSetId | 0 = 0;
  const pClearTr = builder.addComputePass(`${name}.refl-clear-unused-trace-tiles`, {
    when: isReflActive,
    bufferReads: [tgh.clearTileArgs, tgh.clearTiles, tgh.clearTraceTileArgs, tgh.clearTraceTiles],
    textureWrites: [h.reflRaw, h.reflRay],
    prepare(_frame, res) {
      const ds = ctx.getDownsampleFactor();
      const tileBuf = ds === 1 ? tb.clearTiles : tb.clearTraceTiles;
      if (tileBuf === 0) {
        clearTrBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, tileBuf, 0);
      res.bindTexture(b, 1, h.reflRaw);
      res.bindTexture(b, 2, h.reflRay);
      clearTrBg = b.finish();
    },
    encode(pass) {
      if (clearTrBg === 0) return;
      const args = ctx.getDownsampleFactor() === 1 ? tb.clearTileArgs : tb.clearTraceTileArgs;
      if (args !== 0) pass.dispatchIndirect(ts.clearUnusedTraceTiles, clearTrBg, args, 0);
    },
  });
  if (!pClearTr.ok) return pClearTr;

  let traceBg: BindingSetId | 0 = 0;
  const pTrace = builder.addComputePass(`${name}.refl-trace`, {
    when: isReflActive,
    textureReads: [
      h.depthView,
      h.hzb,
      h.gbufNormal,
      h.gbufMetalRough,
      h.srcColor,
      h.gbufDiffuse,
      h.giRead,
      h.giGeomRead,
      h.rcFinalIrr,
      h.rcOcc,
      h.shadingAux,
      prevScHandle,
      h.sceneVelocity,
    ],
    bufferReads: [
      h.rcUbo,
      h.rcIndir,
      h.rcMeta,
      tgh.activeTileArgs,
      tgh.activeTiles,
      tgh.traceTileArgs,
      tgh.traceTiles,
    ],
    textureWrites: [h.reflRaw, h.reflRay],
    bufferWrites: [h.reflCtrl, h.reflHwrtRays],
    prepare(_frame, res) {
      const ds = ctx.getDownsampleFactor();
      const tileBuf = ds === 1 ? tb.activeTiles : tb.traceTiles;
      if (tileBuf === 0) {
        traceBg = 0;
        return;
      }
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.depthView);
      res.bindTexture(b, 2, h.hzb);
      res.bindTexture(b, 3, h.gbufNormal);
      res.bindTexture(b, 4, h.gbufMetalRough);
      res.bindTexture(b, 5, h.srcColor);
      res.bindTexture(b, 6, h.gbufDiffuse);
      res.bindTexture(b, 7, h.giRead);
      res.bindTexture(b, 8, h.giGeomRead);
      b.bindBuffer(9, bufs.rcUbo, 0);
      b.bindBuffer(10, bufs.rcIndir, 0);
      b.bindBuffer(11, bufs.rcMeta, 0);
      res.bindTexture(b, 12, h.rcFinalIrr);
      res.bindTexture(b, 13, h.rcOcc);
      b.bindSampler(14, ctx.linearSampler);
      res.bindTexture(b, 15, h.reflRaw);
      res.bindTexture(b, 16, h.reflRay);
      b.bindBuffer(17, bufs.reflCtrl, 0);
      b.bindBuffer(18, bufs.reflHwrtRays, 0);
      res.bindTexture(b, 19, h.shadingAux);
      res.bindTexture(b, 21, prevScHandle);
      b.bindBuffer(22, tileBuf, 0);
      res.bindTexture(b, 23, h.sceneVelocity);
      traceBg = b.finish();
    },
    encode(pass) {
      if (traceBg === 0) return;
      const args = ctx.getDownsampleFactor() === 1 ? tb.activeTileArgs : tb.traceTileArgs;
      if (args !== 0) pass.dispatchIndirect(ts.reflTraceTiled, traceBg, args, 0);
    },
  });
  if (!pTrace.ok) return pTrace;

  let indBg: BindingSetId | 0 = 0;
  const pInd = builder.addComputePass(`${name}.refl-setup-indirect`, {
    when: isReflActive,
    bufferWrites: [h.reflCtrl, h.reflIndirectArgs],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(1, bufs.reflCtrl, 0);
      b.bindBuffer(2, bufs.reflIndirectArgs, 0);
      indBg = b.finish();
    },
    encode(pass) {
      if (indBg !== 0) pass.dispatch(ts.reflSetupIndirect, indBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInd.ok) return pInd;

  if (ctx.customHitCtx !== undefined) {
    const pClear = addCustomHitClearPass(builder, ctx.customHitCtx);
    if (!pClear.ok) return pClear;
  }

  const pHwrt = addDynamicGiReflHwrtAndPbrHitPasses(builder, {
    prefix: name,
    isActive: isReflActive,
    isFarFieldEnabled: ctx.isFarFieldEnabled,
    getUbo: () => ctx.getUbo(),
    reflTraceHwrtShader: ctx.reflTraceHwrtShader,
    linearSampler: ctx.linearSampler,
    repeatSampler: ctx.repeatSampler,
    reflRaw: h.reflRaw,
    rcFinalIrr: h.rcFinalIrr,
    rcFinalRad: h.rcFinalRad,
    rcOcc: h.rcOcc,
    atmoIblCube: h.atmoIblCube,
    lightFunctionAtlas: h.lightFunctionAtlas,
    cloudShadowMap: h.cloudShadowMap,
    reflCtrl: h.reflCtrl,
    reflHwrtRays: h.reflHwrtRays,
    reflIndirectArgs: h.reflIndirectArgs,
    rcUbo: h.rcUbo,
    rcIndir: h.rcIndir,
    rcMeta: h.rcMeta,
    scUpdateCtx: h.scUpdateCtx,
    wlgBuf: h.wlgBuf,
    customHitWriteBufs: [h.customHit.ctrl, h.customHit.hits],
    getBuffers: (frame) => {
      const bufs = ctx.getBuffers();
      const ch = bufs.customHitBufs;
      const useCustom = ctx.isCustomHitActive(frame) && ch.ctrl !== 0 && ch.hits !== 0;
      return {
        rcUbo: bufs.rcUbo,
        rcIndir: bufs.rcIndir,
        rcMeta: bufs.rcMeta,
        wlg: bufs.wlg,
        reflCtrl: bufs.reflCtrl,
        reflHwrtRays: bufs.reflHwrtRays,
        reflIndirectArgs: bufs.reflIndirectArgs,
        customCtrl: useCustom ? ch.ctrl : ch.dummyCtrl,
        customHits: useCustom ? ch.hits : ch.dummyHits,
      };
    },
    bindLightMods: ctx.bindLightMods,
    bindCloudShadow: ctx.bindCloudShadow,
    pbrHit: ctx.pbrHit,
    farField: {
      shaders: ts,
      bufs: tb,
      graphBufs: tgh,
    },
    screenColor: {
      depthView: h.depthView,
      hzb: h.hzb,
      normal: h.gbufNormal,
      prevSceneColor: prevScHandle,
      giGeomRead: h.giGeomRead,
      sceneVelocity: h.sceneVelocity,
    },
  });
  if (!pHwrt.ok) return pHwrt;

  if (ctx.customHitCtx !== undefined) {
    const pRes = addCustomHitResolvePasses(builder, ctx.customHitCtx);
    if (!pRes.ok) return pRes;
  }
  return ok(undefined);
}

function addTiledResolveAndDenoisePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;

  let clearBg: BindingSetId | 0 = 0;
  const pClearEmpty = builder.addComputePass(`${name}.refl-clear-empty-tiles`, {
    when: isReflActive,
    bufferReads: [tgh.clearTileArgs, tgh.clearTiles],
    textureWrites: [h.reflResolved, h.reflHistWrite, h.reflMetaWrite, h.reflFilt],
    prepare(_frame, res) {
      if (tb.clearTiles === 0) {
        clearBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, tb.clearTiles, 0);
      res.bindTexture(b, 1, h.reflResolved);
      res.bindTexture(b, 2, h.reflHistWrite);
      res.bindTexture(b, 3, h.reflMetaWrite);
      res.bindTexture(b, 4, h.reflFilt);
      clearBg = b.finish();
    },
    encode(pass) {
      if (clearBg !== 0 && tb.clearTileArgs !== 0) {
        pass.dispatchIndirect(ts.clearEmptyTiles, clearBg, tb.clearTileArgs, 0);
      }
    },
  });
  if (!pClearEmpty.ok) return pClearEmpty;

  let resolveBg: BindingSetId | 0 = 0;
  const pResolve = builder.addComputePass(`${name}.refl-resolve`, {
    when: isReflActive,
    textureReads: [h.reflRaw, h.reflRay, h.depthView, h.gbufNormal, h.gbufMetalRough, h.shadingAux],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflResolved],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        resolveBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflRaw);
      res.bindTexture(b, 2, h.reflRay);
      res.bindTexture(b, 3, h.depthView);
      res.bindTexture(b, 4, h.gbufNormal);
      res.bindTexture(b, 5, h.gbufMetalRough);
      res.bindTexture(b, 6, h.reflResolved);
      res.bindTexture(b, 7, h.shadingAux);
      b.bindBuffer(8, tb.activeTiles, 0);
      resolveBg = b.finish();
    },
    encode(pass) {
      if (resolveBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflResolveTiled, resolveBg, tb.activeTileArgs, 0);
      }
    },
  });
  if (!pResolve.ok) return pResolve;

  let denoiseBg: BindingSetId | 0 = 0;
  const pDenoise = builder.addComputePass(`${name}.refl-denoise`, {
    when: isReflActive,
    textureReads: [
      h.reflResolved,
      h.reflHistRead,
      h.reflMetaRead,
      h.depthView,
      h.gbufNormal,
      h.gbufMetalRough,
      h.giGeomRead,
      h.sceneVelocity,
      h.shadingAux,
    ],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflHistWrite, h.reflMetaWrite],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        denoiseBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflResolved);
      res.bindTexture(b, 2, h.reflHistRead);
      res.bindTexture(b, 3, h.reflMetaRead);
      res.bindTexture(b, 4, h.depthView);
      res.bindTexture(b, 5, h.gbufNormal);
      res.bindTexture(b, 6, h.gbufMetalRough);
      res.bindTexture(b, 7, h.giGeomRead);
      res.bindTexture(b, 8, h.reflHistWrite);
      res.bindTexture(b, 9, h.reflMetaWrite);
      res.bindTexture(b, 10, h.sceneVelocity);
      res.bindTexture(b, 11, h.shadingAux);
      b.bindBuffer(12, tb.activeTiles, 0);
      denoiseBg = b.finish();
    },
    encode(pass) {
      if (denoiseBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflDenoiseTiled, denoiseBg, tb.activeTileArgs, 0);
      }
    },
  });
  if (!pDenoise.ok) return pDenoise;

  let spatialBg: BindingSetId | 0 = 0;
  const pSpatial = builder.addComputePass(`${name}.refl-spatial`, {
    when: isReflActive,
    textureReads: [
      h.reflHistWrite,
      h.reflMetaWrite,
      h.depthView,
      h.gbufNormal,
      h.gbufMetalRough,
      h.shadingAux,
    ],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflFilt],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        spatialBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflHistWrite);
      res.bindTexture(b, 2, h.reflMetaWrite);
      res.bindTexture(b, 3, h.depthView);
      res.bindTexture(b, 4, h.gbufNormal);
      res.bindTexture(b, 5, h.gbufMetalRough);
      res.bindTexture(b, 6, h.reflFilt);
      res.bindTexture(b, 7, h.shadingAux);
      b.bindBuffer(8, tb.activeTiles, 0);
      spatialBg = b.finish();
    },
    encode(pass) {
      if (spatialBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflSpatialTiled, spatialBg, tb.activeTileArgs, 0);
      }
    },
  });
  return pSpatial.ok ? ok(undefined) : pSpatial;
}

/**
 * Installs the tile-classified, indirect-dispatched DynamicGi reflection pipeline
 * (`1x1` full-res or `2x2` half-res) into `builder`. Rough and sky 8x8 tiles run only the
 * lightweight clear pass and execute zero reflection trace/resolve/denoise/spatial work.
 */
export function addDynamicGiTiledReflectionPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTiledReflectionPassContext,
): Result<void, KernelError> {
  const pCls = addTileClassificationPasses(builder, ctx);
  if (!pCls.ok) return pCls;
  const pTrace = addTiledTraceAndHwrtPasses(builder, ctx);
  if (!pTrace.ok) return pTrace;
  return addTiledResolveAndDenoisePasses(builder, ctx);
}
