// Lightweight Cluster-LOD raster draw encoder and pure config/bundle helpers shared by
// core render-graph passes without pulling `ClusterLodController`, `RendererClusterLodState`,
// or Cluster-LOD WGSL shaders into bundles that do not mount `clusterLodPlugin`.

import type { KernelGraphFrameResources, KernelGraphRasterEncoder } from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, MaterialId, ShaderProgramId } from '../kernel-primitives.js';
import {
  RENDER_STATE_DEPTH_COMPARE_HI,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_PLANNER_METADATA_MASK,
  RENDER_STATE_SEEDED_EQUAL,
} from '../kernel-primitives.js';
import type { CachedMaterialRecord } from '../standard-renderer-resources.js';
import type { KernelResourceKey } from '../types.js';
import { type ClusterLodConsumer, recordClusterLodConsumer } from './cluster-lod-consumers.js';
import type { ClusterLodPreparedViewPlan } from './cluster-lod-controller.js';
import type {
  PreparedClusterLodFrameBundle,
  ResolvedClusterLodConfig,
} from './cluster-lod-renderer-bridge.js';
import type {
  ClusterLodFrameOptions,
  ClusterLodPreparedInstanceDraw,
} from './cluster-lod-types.js';

export {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  CLUSTER_LOD_SELECTED_DRAW_OFFSET,
} from './cluster-lod-types.js';

export const GEOMETRY_ROUTING_PATH_SKY = 0;
export const GEOMETRY_ROUTING_PATH_CLUSTER_GBUFFER = 1;
export const GEOMETRY_ROUTING_PATH_CLUSTER_VB = 2;
export const GEOMETRY_ROUTING_PATH_ORDINARY_GBUFFER = 3;
export const GEOMETRY_ROUTING_PATH_ORDINARY_VB = 4;
export const GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY = 5;
export const GEOMETRY_ROUTING_PATH_CLUSTER_FORWARD = 6;
export const GEOMETRY_ROUTING_PATH_ORDINARY_FORWARD = 7;

export const GEOMETRY_ROUTING_META_OMITTED_IN_MAIN_BIT = 0x4000_0000;
export const GEOMETRY_ROUTING_HIT_FLAG_HAS_MAIN_DEPTH = 1 << 24;
export const GEOMETRY_ROUTING_HIT_FLAG_MAIN_UNMATCHED = 1 << 25;
export const GEOMETRY_ROUTING_RAW_OPAQUE_HITS_SHIFT = 26;
export const GEOMETRY_ROUTING_RAW_OPAQUE_HITS_MASK = 0x3f;

const BGL_SLOT_VIEW = 0;
const BGL_SLOT_MATERIAL = 1;
const BGL_SLOT_INSTANCES = 3;

const VIEW_OFFSET_SCRATCH = new Uint32Array(1);
const INDIRECT_DEPTH_COMPARE_MASK = (0x3 << 1) | RENDER_STATE_DEPTH_COMPARE_HI;

const EMPTY_SHADOW_PLANS: ReadonlyMap<string, ClusterLodPreparedViewPlan> = new Map();
const EMPTY_CUT_CHANGED: ReadonlySet<number> = new Set();
const EMPTY_CLUSTER_LOD_PLANS: readonly ClusterLodPreparedViewPlan[] = Object.freeze([]);
export const EMPTY_CLUSTER_LOD_MAIN_DRAWS: readonly ClusterLodPreparedInstanceDraw[] =
  Object.freeze([]);
export const EMPTY_CLUSTER_LOD_BUNDLE: PreparedClusterLodFrameBundle = Object.freeze({
  active: false,
  mainPlan: undefined,
  allPlans: EMPTY_CLUSTER_LOD_PLANS,
  shadowPlans: EMPTY_SHADOW_PLANS,
  cutChangedObjectIds: EMPTY_CUT_CHANGED,
});

export function formatClusterLodShadowCacheKey(
  opt: boolean | ClusterLodFrameOptions | undefined,
): string {
  if (opt === undefined || opt === false) return '0';
  if (opt === true) return '1';
  return `${opt.enabled !== false ? 1 : 0}:${opt.shadowTargetPixelsPerEdge ?? ''}:${opt.maxShadowInstances ?? ''}:${opt.overrideProjectedScale ?? ''}`;
}

export function resolveClusterLodConfig(
  opt: boolean | ClusterLodFrameOptions | undefined,
): ResolvedClusterLodConfig {
  if (opt === undefined || opt === false) return { enabled: false };
  if (opt === true) return { enabled: true };
  return {
    enabled: opt.enabled !== false,
    targetPixelsPerEdge: opt.targetPixelsPerEdge,
    shadowTargetPixelsPerEdge: opt.shadowTargetPixelsPerEdge,
    maxShadowInstances: opt.maxShadowInstances,
    reuseShadowCuts: opt.reuseShadowCuts,
    overrideProjectedScale: opt.overrideProjectedScale,
    outputCapacityOverride: opt.outputCapacityOverride,
    maxBatchByteBudgetOverride: opt.maxBatchByteBudgetOverride,
    tierSafetyMultiplier: opt.tierSafetyMultiplier,
    motionHistoryMode: opt.motionHistoryMode,
    cpuSelectionMode: opt.cpuSelectionMode,
    pooledIndexBytesPerRow: opt.pooledIndexBytesPerRow,
    shareTierIndexHeadroom: opt.shareTierIndexHeadroom,
    compactVisibleReferences: opt.compactVisibleReferences,
    twoPassOcclusion: opt.twoPassOcclusion,
    gpuTraversalMode: opt.gpuTraversalMode,
    maxVisibleClustersOverride: opt.maxVisibleClustersOverride,
  };
}

export function buildMaterialsByIdMap(
  materialsByKey: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
  out: Map<MaterialId, CachedMaterialRecord>,
): Map<MaterialId, CachedMaterialRecord> {
  out.clear();
  for (const mat of materialsByKey.values()) {
    out.set(mat.materialId, mat);
    if (mat.skinnedMaterialId !== undefined) out.set(mat.skinnedMaterialId, mat);
  }
  return out;
}

export interface ClusterLodRasterEncodeOptions {
  readonly consumer?: ClusterLodConsumer;
  readonly viewUniformOffset: number;
  readonly extraBindings: BindingSetId | 0;
  readonly overrideShader?: ShaderProgramId | undefined;
  readonly resolveDrawShader?: ((d: ClusterLodPreparedInstanceDraw) => ShaderProgramId) | undefined;
  readonly resolveSeededDepth?: ((d: ClusterLodPreparedInstanceDraw) => boolean) | undefined;
  readonly overrideRenderStateBits?: number | undefined;
  readonly passAttachmentId: number;
  readonly seededDepth?: boolean | undefined;
}

function resolveClusterLodRenderStateBits(renderStateBits: number, seededDepth: boolean): number {
  let bits = renderStateBits;
  if (seededDepth && (bits & RENDER_STATE_DEPTH_WRITE) !== 0) {
    const cmp = ((bits >>> 1) & 0x3) | (((bits >>> 7) & 0x1) << 2);
    if (cmp !== 3) {
      if ((bits & RENDER_STATE_SEEDED_EQUAL) !== 0) {
        bits =
          (bits & ~(RENDER_STATE_DEPTH_WRITE | INDIRECT_DEPTH_COMPARE_MASK)) |
          RENDER_STATE_DEPTH_EQUAL;
      } else {
        const wasLegacyWriteOnly =
          (bits & ~RENDER_STATE_PLANNER_METADATA_MASK) === RENDER_STATE_DEPTH_WRITE;
        bits &= ~RENDER_STATE_DEPTH_WRITE;
        if (wasLegacyWriteOnly) {
          bits |= RENDER_STATE_DEPTH_GREATER_EQUAL;
        }
      }
    }
  }
  return (bits & ~RENDER_STATE_PLANNER_METADATA_MASK) >>> 0;
}

export function prepareClusterLodRowSliceBindings(
  res: KernelGraphFrameResources,
  draws: readonly ClusterLodPreparedInstanceDraw[] | undefined,
  out: BindingSetId[],
): void {
  out.length = 0;
  if (draws === undefined || draws.length === 0) return;
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    if (d === undefined) continue;
    const b = res.beginBindingSet();
    b.bindBuffer(0, d.rowSliceBuffer, d.rowSliceByteOffset);
    out[i] = b.finish();
  }
}

interface RasterTrackerState {
  curShader: number;
  curState: number;
  curLayout: number;
  curMat: number;
  curMesh: number;
  curIb: number;
  viewBound: boolean;
  emitted: number;
}

function bindClusterLodDrawState(
  pass: KernelGraphRasterEncoder,
  d: ClusterLodPreparedInstanceDraw,
  g3Bg: BindingSetId,
  ib: BufferId,
  opts: ClusterLodRasterEncodeOptions,
  st: RasterTrackerState,
): boolean {
  const resolvedOverride =
    opts.resolveDrawShader !== undefined ? opts.resolveDrawShader(d) : opts.overrideShader;
  const shaderId =
    resolvedOverride !== undefined && resolvedOverride !== 0 ? resolvedOverride : d.shaderProgramId;
  if (shaderId === 0 || ib === 0) return false;

  const seeded =
    opts.resolveSeededDepth !== undefined ? opts.resolveSeededDepth(d) : opts.seededDepth === true;
  const stateBits =
    opts.overrideRenderStateBits ?? resolveClusterLodRenderStateBits(d.renderStateBits, seeded);

  if (shaderId !== st.curShader || stateBits !== st.curState || d.vertexLayoutId !== st.curLayout) {
    st.curShader = shaderId;
    st.curState = stateBits;
    st.curLayout = d.vertexLayoutId;
    pass.setShaderPipeline(shaderId, stateBits, opts.passAttachmentId, d.vertexLayoutId);
    st.viewBound = false;
    st.curMat = -1;
  }
  if (!st.viewBound) {
    pass.setBindGroup(BGL_SLOT_VIEW, opts.extraBindings as BindingSetId, VIEW_OFFSET_SCRATCH);
    st.viewBound = true;
  }
  if (d.materialId !== st.curMat) {
    st.curMat = d.materialId;
    pass.setBindGroup(BGL_SLOT_MATERIAL, d.materialId as unknown as BindingSetId);
  }
  pass.setBindGroup(BGL_SLOT_INSTANCES, g3Bg);
  if (d.meshId !== st.curMesh) {
    st.curMesh = d.meshId;
    pass.setVertexBuffer(0, d.meshId, 0);
  }
  if (ib !== st.curIb) {
    st.curIb = ib;
    pass.setIndexBuffer(ib, true, 0, true);
  }
  return true;
}

export function encodeClusterLodPairedIndirectDraws(
  pass: KernelGraphRasterEncoder,
  draws: readonly ClusterLodPreparedInstanceDraw[] | undefined,
  rowSliceBgs: readonly BindingSetId[],
  opts: ClusterLodRasterEncodeOptions,
): number {
  if (draws === undefined || draws.length === 0) return 0;
  VIEW_OFFSET_SCRATCH[0] = opts.viewUniformOffset >>> 0;

  const st: RasterTrackerState = {
    curShader: -1,
    curState: -1,
    curLayout: -1,
    curMat: -1,
    curMesh: -1,
    curIb: -1,
    viewBound: false,
    emitted: 0,
  };

  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    const g3Bg = rowSliceBgs[i];
    if (d === undefined || g3Bg === undefined) continue;
    if (d.fallbackOnly === true) {
      if (bindClusterLodDrawState(pass, d, g3Bg, d.fallbackIndexBuffer, opts, st)) {
        pass.drawIndexed(d.fallbackIndexCount, 1, d.fallbackFirstIndex ?? 0, 0, 0);
        st.emitted += 1;
      }
      continue;
    }
    if (bindClusterLodDrawState(pass, d, g3Bg, d.selectedIndexBuffer, opts, st)) {
      pass.drawIndexedIndirect(d.drawPairBuffer, d.selectedDrawByteOffset);
      if (opts.consumer) recordClusterLodConsumer(d, opts.consumer, false);
      st.emitted += 1;
    }
  }

  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    const g3Bg = rowSliceBgs[i];
    if (d === undefined || g3Bg === undefined || d.fallbackOnly === true) continue;
    if (bindClusterLodDrawState(pass, d, g3Bg, d.fallbackIndexBuffer, opts, st)) {
      pass.drawIndexedIndirect(d.drawPairBuffer, d.fallbackDrawByteOffset);
      if (opts.consumer) recordClusterLodConsumer(d, opts.consumer, true);
      st.emitted += 1;
    }
  }

  if (st.emitted > 0) {
    pass.setBindGroup(BGL_SLOT_INSTANCES, 0 as BindingSetId);
  }
  return st.emitted;
}
