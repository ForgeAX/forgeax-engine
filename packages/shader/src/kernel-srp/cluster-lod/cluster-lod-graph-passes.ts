// RenderGraph 2D-batched compute selection pass (`cluster-lod-select`), paired indirect 4BGL draw encoder,
// and auxiliary debug-ID raster pass (`cluster-lod-debug-raster`) for GPU-Driven Cluster LOD v2.

import type {
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  RENDER_STATE_DEPTH_COMPARE_HI,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_HAS_STENCIL_REF,
  RENDER_STATE_SEEDED_EQUAL,
  RENDER_STATE_STENCIL_REF_MASK,
  type Result,
} from '../kernel-primitives.js';
import { applyPassViewportScissor } from '../standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import type {
  ClusterLodBatchDispatchPlan,
  ClusterLodPreparedViewPlan,
} from './cluster-lod-controller.js';
import type { ClusterLodPreparedInstanceDraw } from './cluster-lod-types.js';

const BGL_SLOT_VIEW = 0;
const BGL_SLOT_MATERIAL = 1;
const BGL_SLOT_INSTANCES = 3;

const VIEW_OFFSET_SCRATCH = new Uint32Array(1);
const DEBUG_DRAW_UBO_WORDS = new Uint32Array(8);
const DEBUG_DRAW_UBO_BYTES = new Uint8Array(DEBUG_DRAW_UBO_WORDS.buffer);

const INDIRECT_DEPTH_COMPARE_MASK = (0x3 << 1) | RENDER_STATE_DEPTH_COMPARE_HI;
const INDIRECT_PLANNER_METADATA_MASK =
  RENDER_STATE_SEEDED_EQUAL | RENDER_STATE_HAS_STENCIL_REF | RENDER_STATE_STENCIL_REF_MASK;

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
          (bits & ~INDIRECT_PLANNER_METADATA_MASK) === RENDER_STATE_DEPTH_WRITE;
        bits &= ~RENDER_STATE_DEPTH_WRITE;
        if (wasLegacyWriteOnly) {
          bits |= RENDER_STATE_DEPTH_GREATER_EQUAL;
        }
      }
    }
  }
  return (bits & ~INDIRECT_PLANNER_METADATA_MASK) >>> 0;
}

interface PreparedSelectBatchBindings {
  readonly initShaderId: ShaderProgramId;
  readonly decideShaderId: ShaderProgramId;
  readonly emitShaderId: ShaderProgramId;
  readonly finishShaderId: ShaderProgramId;
  readonly traverseShaderId?: ShaderProgramId | undefined;
  readonly batchSize: number;
  readonly decisionsOnly: boolean;
  readonly initBg: BindingSetId;
  readonly initWorkgroupsX: number;
  readonly decideBgs: readonly BindingSetId[];
  readonly decideWorkgroupsX: readonly number[];
  readonly traverseBg?: BindingSetId | undefined;
  readonly traverseWorkgroupsX: number;
  readonly emitBg: BindingSetId;
  readonly emitWorkgroupsX: number;
  readonly finishBg: BindingSetId;
  readonly finishWorkgroupsX: number;
}

function prepareBatchSelectBindings(
  res: KernelGraphFrameResources,
  plan: ClusterLodPreparedViewPlan,
  batch: ClusterLodBatchDispatchPlan,
): PreparedSelectBatchBindings {
  const batchSlice = res.writeUniform(batch.batchUniformBytes);
  const asset = batch.asset;

  const initSet = res.beginBindingSet();
  initSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
  initSet.bindBuffer(1, batch.decisionsBuffer);
  initSet.bindBuffer(2, batch.countersBuffer);
  const initBg = initSet.finish();

  const decideBgs: BindingSetId[] = [];
  const decideWorkgroupsX: number[] = [];
  for (let l = 0; l < asset.levelRanges.length; l++) {
    const range = asset.levelRanges[l] as readonly [number, number];
    const lvlBytes = asset.levelUniformBytes[l] as Uint8Array;
    const lvlSlice = res.writeUniform(lvlBytes);
    const decSet = res.beginBindingSet();
    decSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
    decSet.bindUniformSlice(1, lvlSlice.offset, lvlSlice.length);
    decSet.bindBuffer(2, batch.selectParamsBuffer);
    decSet.bindBuffer(3, asset.groupsBuffer);
    decSet.bindBuffer(4, asset.clustersBuffer);
    decSet.bindBuffer(5, asset.inputsBuffer);
    decSet.bindBuffer(6, batch.decisionsBuffer);
    decideBgs.push(decSet.finish());
    decideWorkgroupsX.push(Math.max(1, Math.ceil(range[1] / 64)));
  }

  const decisionsOnly = batch.decisionsOnly === true;
  if (decisionsOnly) {
    return {
      initShaderId: plan.initShaderId,
      decideShaderId: plan.decideShaderId,
      emitShaderId: plan.emitShaderId,
      finishShaderId: plan.finishShaderId,
      batchSize: batch.batchSize,
      decisionsOnly: true,
      initBg,
      initWorkgroupsX: Math.max(1, Math.ceil(asset.tables.groupCount / 64)),
      decideBgs,
      decideWorkgroupsX,
      traverseWorkgroupsX: 0,
      emitBg: 0 as BindingSetId,
      emitWorkgroupsX: 0,
      finishBg: 0 as BindingSetId,
      finishWorkgroupsX: 0,
    };
  }

  const hier = batch.hierarchyTraverse;
  let traverseBg: BindingSetId | undefined;
  let emitBg: BindingSetId;
  let emitShaderId: ShaderProgramId;
  let emitWorkgroupsX: number;
  if (hier !== undefined) {
    const frustumSlice = res.writeUniform(hier.frustumUniformBytes);
    const travSet = res.beginBindingSet();
    travSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
    travSet.bindUniformSlice(1, frustumSlice.offset, frustumSlice.length);
    travSet.bindBuffer(2, batch.selectParamsBuffer);
    travSet.bindBuffer(3, hier.nodesBuffer);
    travSet.bindBuffer(4, hier.leafIdsBuffer);
    travSet.bindBuffer(5, asset.clustersBuffer);
    travSet.bindBuffer(6, batch.decisionsBuffer);
    travSet.bindBuffer(7, hier.traverseCountersBuffer);
    travSet.bindBuffer(8, hier.visibleRecordsBuffer);
    traverseBg = travSet.finish();

    const emitVisSet = res.beginBindingSet();
    emitVisSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
    emitVisSet.bindBuffer(1, batch.selectParamsBuffer);
    emitVisSet.bindBuffer(2, asset.groupsBuffer);
    emitVisSet.bindBuffer(3, asset.sourceIndicesBuffer);
    emitVisSet.bindBuffer(4, hier.visibleRecordsBuffer);
    emitVisSet.bindBuffer(5, hier.traverseCountersBuffer);
    emitVisSet.bindBuffer(6, batch.countersBuffer);
    emitVisSet.bindBuffer(7, batch.outputIndexBuffer);
    emitVisSet.bindBuffer(8, batch.debugBufferForEmit);
    emitBg = emitVisSet.finish();
    emitShaderId = hier.emitVisibleShaderId;
    emitWorkgroupsX = Math.max(1, Math.ceil(hier.visibleRecordStride / 64));
  } else {
    const emitSet = res.beginBindingSet();
    emitSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
    emitSet.bindBuffer(1, batch.selectParamsBuffer);
    emitSet.bindBuffer(2, asset.groupsBuffer);
    emitSet.bindBuffer(3, asset.clustersBuffer);
    emitSet.bindBuffer(4, asset.sourceIndicesBuffer);
    emitSet.bindBuffer(5, batch.decisionsBuffer);
    emitSet.bindBuffer(6, batch.countersBuffer);
    emitSet.bindBuffer(7, batch.outputIndexBuffer);
    emitSet.bindBuffer(8, batch.debugBufferForEmit);
    emitBg = emitSet.finish();
    emitShaderId = plan.emitShaderId;
    emitWorkgroupsX = Math.max(1, Math.ceil(asset.tables.clusterCount / 64));
  }

  const finishSet = res.beginBindingSet();
  finishSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
  finishSet.bindBuffer(1, batch.selectParamsBuffer);
  finishSet.bindBuffer(2, batch.countersBuffer);
  finishSet.bindBuffer(3, batch.drawPairsBuffer);
  const finishBg = finishSet.finish();

  return {
    initShaderId: plan.initShaderId,
    decideShaderId: plan.decideShaderId,
    emitShaderId,
    finishShaderId: plan.finishShaderId,
    ...(hier !== undefined ? { traverseShaderId: hier.traverseShaderId, traverseBg } : {}),
    batchSize: batch.batchSize,
    decisionsOnly: false,
    initBg,
    initWorkgroupsX: Math.max(1, Math.ceil(asset.tables.groupCount / 64)),
    decideBgs,
    decideWorkgroupsX,
    traverseWorkgroupsX: Math.max(1, batch.batchSize),
    emitBg,
    emitWorkgroupsX,
    finishBg,
    finishWorkgroupsX: Math.max(1, Math.ceil(batch.batchSize / 64)),
  };
}

function hasActiveClusterLodDispatches(frame: KernelStandardPipelineFrame): boolean {
  if (frame.compositeOnly) return false;
  const plans = frame.clusterLodPlans;
  if (plans === undefined || plans.length === 0) return false;
  for (let i = 0; i < plans.length; i++) {
    const p = plans[i];
    if (p?.active === true && p.dispatches.length > 0) return true;
  }
  return false;
}

function encodePhaseBatchedClusterSelect(
  pass: KernelGraphComputeEncoder,
  prepared: readonly PreparedSelectBatchBindings[],
): void {
  const n = prepared.length;
  if (n === 0) return;
  let maxLevels = 0;
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (item === undefined) continue;
    pass.dispatch(item.initShaderId, item.initBg, 0, 0, item.initWorkgroupsX, item.batchSize, 1);
    if (item.decideBgs.length > maxLevels) maxLevels = item.decideBgs.length;
  }
  for (let l = 0; l < maxLevels; l++) {
    for (let i = 0; i < n; i++) {
      const item = prepared[i];
      if (item === undefined || l >= item.decideBgs.length) continue;
      const bg = item.decideBgs[l] as BindingSetId;
      const wgX = item.decideWorkgroupsX[l] as number;
      pass.dispatch(item.decideShaderId, bg, 0, 0, wgX, item.batchSize, 1);
    }
  }
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (
      item !== undefined &&
      !item.decisionsOnly &&
      item.traverseShaderId !== undefined &&
      item.traverseBg !== undefined
    ) {
      pass.dispatch(item.traverseShaderId, item.traverseBg, 0, 0, item.traverseWorkgroupsX, 1, 1);
    }
  }
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (item !== undefined && !item.decisionsOnly) {
      pass.dispatch(item.emitShaderId, item.emitBg, 0, 0, item.emitWorkgroupsX, item.batchSize, 1);
    }
  }
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (item !== undefined && !item.decisionsOnly) {
      pass.dispatch(item.finishShaderId, item.finishBg, 0, 0, item.finishWorkgroupsX, 1, 1);
    }
  }
}

export function addClusterLodSelectPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  const zero = 0 as BufferId;
  const drawPairHandle = builder.importBuffer('cluster-lod-draw-pair', (f) => {
    const mainBuf = f.clusterLodMainPlan?.dispatches[0]?.drawPairsBuffer;
    if (mainBuf !== undefined && mainBuf !== 0) return mainBuf;
    const activePlan = f.clusterLodPlans?.find(
      (p) => p.dispatches.length > 0 && p.dispatches[0]?.drawPairsBuffer !== 0,
    );
    return activePlan?.dispatches[0]?.drawPairsBuffer ?? zero;
  });
  if (!drawPairHandle.ok) return drawPairHandle;

  const prepared: PreparedSelectBatchBindings[] = [];
  return builder.addComputePass('cluster-lod-select', {
    when: hasActiveClusterLodDispatches,
    bufferWrites: [drawPairHandle.value],
    prepare(frame, res) {
      prepared.length = 0;
      const plans = frame.clusterLodPlans;
      if (plans === undefined) return;
      for (let pIdx = 0; pIdx < plans.length; pIdx++) {
        const plan = plans[pIdx];
        if (plan?.active !== true) continue;
        for (let i = 0; i < plan.dispatches.length; i++) {
          const batch = plan.dispatches[i];
          if (batch !== undefined) {
            prepared.push(prepareBatchSelectBindings(res, plan, batch));
          }
        }
      }
    },
    encode(pass: KernelGraphComputeEncoder) {
      encodePhaseBatchedClusterSelect(pass, prepared);
    },
  });
}

export interface ClusterLodRasterEncodeOptions {
  readonly viewUniformOffset: number;
  readonly extraBindings: BindingSetId | 0;
  readonly overrideShader?: ShaderProgramId | undefined;
  readonly overrideRenderStateBits?: number | undefined;
  readonly passAttachmentId: number;
  readonly seededDepth?: boolean | undefined;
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
  const shaderId =
    opts.overrideShader !== undefined && opts.overrideShader !== 0
      ? opts.overrideShader
      : d.shaderProgramId;
  if (shaderId === 0 || ib === 0) return false;

  const stateBits =
    opts.overrideRenderStateBits ??
    resolveClusterLodRenderStateBits(d.renderStateBits, opts.seededDepth === true);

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

  // Pass 0: emit all selected indirect draws (and fallbackOnly shadow draws) so shared
  // `batchOutputIndexBuffer` stays bound across all instances in the same batch.
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    const g3Bg = rowSliceBgs[i];
    if (d === undefined || g3Bg === undefined) continue;
    if (d.fallbackOnly === true) {
      if (bindClusterLodDrawState(pass, d, g3Bg, d.fallbackIndexBuffer, opts, st)) {
        pass.drawIndexed(d.fallbackIndexCount, 1, 0, 0, 0);
        st.emitted += 1;
      }
      continue;
    }
    if (bindClusterLodDrawState(pass, d, g3Bg, d.selectedIndexBuffer, opts, st)) {
      pass.drawIndexedIndirect(d.drawPairBuffer, d.selectedDrawByteOffset);
      st.emitted += 1;
    }
  }

  // Pass 1: emit all paired fallback indirect draws so shared `asset.fallbackIndexBuffer`
  // stays bound across all instances of the same asset without ping-pong thrashing.
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    const g3Bg = rowSliceBgs[i];
    if (d === undefined || g3Bg === undefined || d.fallbackOnly === true) continue;
    if (bindClusterLodDrawState(pass, d, g3Bg, d.fallbackIndexBuffer, opts, st)) {
      pass.drawIndexedIndirect(d.drawPairBuffer, d.fallbackDrawByteOffset);
      st.emitted += 1;
    }
  }

  if (st.emitted > 0) {
    pass.setBindGroup(BGL_SLOT_INSTANCES, 0 as BindingSetId);
  }
  return st.emitted;
}

interface PreparedDebugRasterPair {
  readonly selectedBg: BindingSetId;
  readonly fallbackBg: BindingSetId;
  readonly drawPairBuffer: BufferId;
  readonly selectedDrawByteOffset: number;
  readonly fallbackDrawByteOffset: number;
  readonly stateBits: number;
}

function packDebugRasterUniformScratch(
  sceneRow: number,
  vertexStrideBytes: number,
  isFallback: boolean,
  maxLodLevel: number,
  firstIndex: number,
  firstDebugTri: number,
): Uint8Array {
  DEBUG_DRAW_UBO_WORDS[0] = sceneRow >>> 0;
  DEBUG_DRAW_UBO_WORDS[1] = Math.max(3, Math.floor(vertexStrideBytes / 4)) >>> 0;
  DEBUG_DRAW_UBO_WORDS[2] = isFallback ? 1 : 0;
  DEBUG_DRAW_UBO_WORDS[3] = Math.max(1, maxLodLevel | 0) >>> 0;
  DEBUG_DRAW_UBO_WORDS[4] = firstIndex >>> 0;
  DEBUG_DRAW_UBO_WORDS[5] = firstDebugTri >>> 0;
  DEBUG_DRAW_UBO_WORDS[6] = 0;
  DEBUG_DRAW_UBO_WORDS[7] = 0;
  return DEBUG_DRAW_UBO_BYTES;
}

export function addClusterLodDebugRasterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  renderScale?: number,
): Result<KernelGraphTextureHandle, KernelError> {
  const scaleDesc =
    renderScale !== undefined && renderScale < 0.999
      ? { size: 'surface-scaled' as const, scale: renderScale }
      : { size: 'surface' as const };
  const texRes = builder.createTexture('cluster-lod-vis-id', {
    format: 'rgba32uint',
    ...scaleDesc,
  });
  if (!texRes.ok) return texRes;

  const pairs: PreparedDebugRasterPair[] = [];
  const passRes = builder.addRasterPass('cluster-lod-debug-raster', {
    when: (frame) => !frame.compositeOnly && frame.clusterLodDebugActive === true,
    colorAttachments: [
      { target: texRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(mainDepth.format.includes('stencil')
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    prepare(frame, res) {
      pairs.length = 0;
      const plan = frame.clusterLodMainPlan;
      if (plan?.active !== true || plan.debugRasterShaderId === 0) return;
      for (let i = 0; i < plan.draws.length; i++) {
        const d = plan.draws[i];
        if (d === undefined || d.fallbackOnly === true || d.drawPairBuffer === 0) continue;
        const debugBuf = d.debugTriMetaBuffer ?? plan.dummyDebugBuffer;
        if (debugBuf === 0) continue;

        const selUbo = res.writeUniform(
          packDebugRasterUniformScratch(
            d.sceneRow,
            d.vertexStrideBytes,
            false,
            plan.maxLodLevel,
            d.selectedFirstIndex,
            d.debugTriOffset,
          ),
        );
        const selSet = res.beginBindingSet();
        selSet.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
        selSet.bindUniformSlice(1, selUbo.offset, selUbo.length);
        selSet.bindSceneObjects(2);
        selSet.bindMeshVertexBuffer(3, d.meshId);
        selSet.bindBuffer(4, d.selectedIndexBuffer);
        selSet.bindBuffer(5, debugBuf);
        const selectedBg = selSet.finish();

        const fbUbo = res.writeUniform(
          packDebugRasterUniformScratch(
            d.sceneRow,
            d.vertexStrideBytes,
            true,
            plan.maxLodLevel,
            0,
            0,
          ),
        );
        const fbSet = res.beginBindingSet();
        fbSet.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
        fbSet.bindUniformSlice(1, fbUbo.offset, fbUbo.length);
        fbSet.bindSceneObjects(2);
        fbSet.bindMeshVertexBuffer(3, d.meshId);
        fbSet.bindBuffer(4, d.fallbackIndexBuffer);
        fbSet.bindBuffer(5, debugBuf);
        const fallbackBg = fbSet.finish();

        pairs.push({
          selectedBg,
          fallbackBg,
          drawPairBuffer: d.drawPairBuffer,
          selectedDrawByteOffset: d.selectedDrawByteOffset,
          fallbackDrawByteOffset: d.fallbackDrawByteOffset,
          stateBits:
            ((d.renderStateBits & ((0x3 << 3) | RENDER_STATE_FRONT_FACE_CW)) |
              RENDER_STATE_DEPTH_GREATER_EQUAL) >>>
            0,
        });
      }
    },
    encode(pass, frame) {
      const plan = frame.clusterLodMainPlan;
      if (plan?.active !== true || plan.debugRasterShaderId === 0 || pairs.length === 0) return;
      applyPassViewportScissor(pass, frame);
      let curBits = -1;
      for (let i = 0; i < pairs.length; i++) {
        const p = pairs[i];
        if (p === undefined) continue;
        if (p.stateBits !== curBits) {
          curBits = p.stateBits;
          pass.setShaderPipeline(plan.debugRasterShaderId, p.stateBits, 1, 0);
        }
        pass.setBindGroup(0, p.selectedBg);
        pass.drawIndirect(p.drawPairBuffer, p.selectedDrawByteOffset);
        pass.setBindGroup(0, p.fallbackBg);
        pass.drawIndirect(p.drawPairBuffer, p.fallbackDrawByteOffset);
      }
    },
  });
  if (!passRes.ok) return passRes;
  return ok(texRes.value);
}
