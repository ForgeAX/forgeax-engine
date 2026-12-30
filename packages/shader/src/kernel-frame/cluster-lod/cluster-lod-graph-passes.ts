// RenderGraph 2D-batched compute selection pass (`cluster-lod-select`), paired indirect 4BGL draw encoder,
// and auxiliary debug-ID raster pass (`cluster-lod-debug-raster`) for GPU-Driven Cluster LOD v2.

import type {
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_FRONT_FACE_CW,
  type Result,
} from '../kernel-primitives.js';
import { applyPassViewportScissor } from '../standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import type { PreparedVisibilityRasterDraw } from '../visibility-buffer/vb-types.js';
import type {
  ClusterLodBatchDispatchPlan,
  ClusterLodPreparedViewPlan,
} from './cluster-lod-controller.js';
import {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
  type ClusterLodPreparedInstanceDraw,
} from './cluster-lod-types.js';

export {
  type ClusterLodRasterEncodeOptions,
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod-draw-encode.js';

const DEBUG_DRAW_UBO_WORDS = new Uint32Array(8);
const DEBUG_DRAW_UBO_BYTES = new Uint8Array(DEBUG_DRAW_UBO_WORDS.buffer);

interface PreparedSelectBatchBindings {
  readonly reserve?: { shader: ShaderProgramId; bg: BindingSetId } | undefined;
  readonly initShaderId: ShaderProgramId;
  readonly decideShaderId: ShaderProgramId;
  readonly emitShaderId: ShaderProgramId;
  readonly finishShaderId: ShaderProgramId;
  readonly traverseShaderId?: ShaderProgramId | undefined;
  readonly batchSize: number;
  readonly initBg: BindingSetId;
  readonly initWorkgroupsX: number;
  readonly decideBgs: readonly BindingSetId[];
  readonly decideWorkgroupsX: readonly number[];
  readonly traverseBg?: BindingSetId | undefined;
  readonly traverseWorkgroupsX: number;
  readonly emitBg: BindingSetId | undefined;
  readonly emitWorkgroupsX: number;
  readonly shadowCut?: ClusterLodBatchDispatchPlan['shadowCut'];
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

  const hier = batch.hierarchyTraverse;
  let reserve: PreparedSelectBatchBindings['reserve'];
  let traverseBg: BindingSetId | undefined;
  let emitBg: BindingSetId | undefined;
  let emitShaderId: ShaderProgramId;
  let emitWorkgroupsX: number;
  if (hier !== undefined) {
    const hzb = plan.occlusion;
    const deferred = hzb?.defers(batch) ? hzb : undefined;
    const frustumSlice = res.writeUniform(
      deferred
        ? deferred.referenceFrustum(batch, hier.frustumUniformBytes)
        : hier.frustumUniformBytes,
    );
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
    if (hier.compactReferences) travSet.bindBuffer(9, batch.countersBuffer);
    traverseBg = travSet.finish();
    if (batch.indexPool) {
      const args = new Uint32Array([
        batch.batchSize,
        batch.indexPool.capacity,
        Number(!!deferred),
        0,
      ]);
      const slice = res.writeUniform(new Uint8Array(args.buffer));
      const allocation = res.beginBindingSet();
      allocation.bindUniformSlice(0, slice.offset, slice.length);
      allocation.bindBuffer(1, batch.countersBuffer);
      reserve = { shader: batch.indexPool.shader, bg: allocation.finish() };
    }

    if (!deferred) {
      const emitVisSet = res.beginBindingSet();
      emitVisSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
      emitVisSet.bindBuffer(1, batch.selectParamsBuffer);
      emitVisSet.bindBuffer(2, hier.compactReferences ? asset.clustersBuffer : asset.groupsBuffer);
      emitVisSet.bindBuffer(3, asset.sourceIndicesBuffer);
      emitVisSet.bindBuffer(4, hier.visibleRecordsBuffer);
      emitVisSet.bindBuffer(5, hier.traverseCountersBuffer);
      emitVisSet.bindBuffer(6, batch.countersBuffer);
      emitVisSet.bindBuffer(7, batch.outputIndexBuffer);
      emitVisSet.bindBuffer(8, batch.debugBufferForEmit);
      emitBg = emitVisSet.finish();
    }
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
    emitWorkgroupsX =
      batch.emitWorkgroupsX ?? Math.max(1, Math.ceil(asset.tables.clusterCount / 64));
  }

  const finishSet = res.beginBindingSet();
  finishSet.bindUniformSlice(0, batchSlice.offset, batchSlice.length);
  finishSet.bindBuffer(1, batch.selectParamsBuffer);
  finishSet.bindBuffer(2, batch.countersBuffer);
  finishSet.bindBuffer(3, batch.drawPairsBuffer);
  const finishBg = finishSet.finish();

  return {
    reserve,
    initShaderId: plan.initShaderId,
    decideShaderId: plan.decideShaderId,
    emitShaderId,
    finishShaderId: plan.finishShaderId,
    ...(hier !== undefined ? { traverseShaderId: hier.traverseShaderId, traverseBg } : {}),
    batchSize: batch.batchSize,
    initBg,
    initWorkgroupsX: Math.max(1, Math.ceil(asset.tables.groupCount / 64)),
    decideBgs,
    decideWorkgroupsX,
    traverseWorkgroupsX: Math.max(1, batch.batchSize),
    emitBg,
    emitWorkgroupsX,
    finishBg,
    shadowCut: batch.shadowCut,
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

function encodeCut(
  pass: KernelGraphComputeEncoder,
  prepared: readonly PreparedSelectBatchBindings[],
): void {
  const n = prepared.length;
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
}

function encodeTraversal(
  pass: KernelGraphComputeEncoder,
  prepared: readonly PreparedSelectBatchBindings[],
): void {
  const n = prepared.length;
  let firstReserve = n;
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (
      item !== undefined &&
      item.traverseShaderId !== undefined &&
      item.traverseBg !== undefined
    ) {
      pass.dispatch(item.traverseShaderId, item.traverseBg, 0, 0, item.traverseWorkgroupsX, 1, 1);
      if (item.reserve && firstReserve === n) firstReserve = i;
    }
  }
  // Each batch owns its counters. Queue independent traversals before any
  // reservation consumes those UAV writes, then publish ranges before emission.
  for (let i = firstReserve; i < n; i++) {
    const reserve = prepared[i]?.reserve;
    if (reserve) pass.dispatch(reserve.shader, reserve.bg, 0, 0, 1, 1, 1);
  }
}

function encodeEmission(
  pass: KernelGraphComputeEncoder,
  prepared: readonly PreparedSelectBatchBindings[],
): void {
  const n = prepared.length;
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (item?.emitBg !== undefined) {
      pass.dispatch(item.emitShaderId, item.emitBg, 0, 0, item.emitWorkgroupsX, item.batchSize, 1);
    }
  }
}

function encodeFinish(
  pass: KernelGraphComputeEncoder,
  prepared: readonly PreparedSelectBatchBindings[],
): void {
  const n = prepared.length;
  for (let i = 0; i < n; i++) {
    const item = prepared[i];
    if (item !== undefined) {
      pass.dispatch(item.finishShaderId, item.finishBg, 0, 0, item.finishWorkgroupsX, 1, 1);
      if (item.shadowCut) item.shadowCut.status = 'encoded';
    }
  }
}

export function addClusterLodSelectPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets?: KernelPipelineTargets,
  profileMain = false,
  splitCut = false,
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
  const common = {
    when: hasActiveClusterLodDispatches,
    bufferWrites: [drawPairHandle.value],
  };
  function prepare(frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) {
    prepared.length = 0;
    const plans = frame.clusterLodPlans;
    if (plans === undefined) return;
    for (let pIdx = 0; pIdx < plans.length; pIdx++) {
      const plan = plans[pIdx];
      if (plan?.active !== true) continue;
      if (
        plan.occlusion &&
        plan === frame.clusterLodMainPlan &&
        plan.dispatches.some((b) => b.hierarchyTraverse?.compactReferences)
      ) {
        const prepare = targets?.extraMeta?.['cluster-lod-prepare-depth'];
        if (typeof prepare === 'function') prepare(frame, res);
      }
      for (let i = 0; i < plan.dispatches.length; i++) {
        const batch = plan.dispatches[i];
        if (batch !== undefined && !batch.reuseSelection) {
          prepared.push(prepareBatchSelectBindings(res, plan, batch));
        }
      }
    }
  }
  function finish(pass: KernelGraphComputeEncoder) {
    encodeFinish(pass, prepared);
  }
  if (profileMain) {
    const phases = {
      cut: (pass: KernelGraphComputeEncoder) => encodeCut(pass, prepared),
      traverse: (pass: KernelGraphComputeEncoder) => encodeTraversal(pass, prepared),
      emit: (pass: KernelGraphComputeEncoder) => encodeEmission(pass, prepared),
      finish,
    };
    for (const [phase, encode] of Object.entries(phases)) {
      const added = builder.addComputePass(`cluster-lod-select/main/${phase}`, {
        ...common,
        ...(phase === 'cut' ? { prepare } : {}),
        encode,
      });
      if (!added.ok) return added;
    }
    return ok(undefined);
  }
  function consumeCut(pass: KernelGraphComputeEncoder) {
    encodeTraversal(pass, prepared);
    encodeEmission(pass, prepared);
    finish(pass);
  }
  if (splitCut) {
    // Like the draw pair, these graph handles represent the first batch. Each
    // dispatch binds its own buffers, which carry the actual device dependencies.
    const resolveActiveBatchBuffer = (
      frame: KernelStandardPipelineFrame,
      pick: (
        batch: NonNullable<KernelStandardPipelineFrame['clusterLodMainPlan']>['dispatches'][number],
      ) => BufferId,
    ): BufferId => {
      const mainDispatch = frame.clusterLodMainPlan?.dispatches[0];
      if (mainDispatch !== undefined) {
        const mainBuf = pick(mainDispatch);
        if (mainBuf !== 0) return mainBuf;
      }
      const activePlan = frame.clusterLodPlans?.find(
        (p) =>
          p.dispatches.length > 0 && p.dispatches[0] !== undefined && pick(p.dispatches[0]) !== 0,
      );
      const fallbackDispatch = activePlan?.dispatches[0];
      return fallbackDispatch !== undefined ? pick(fallbackDispatch) : zero;
    };
    const decisions = builder.importBuffer('cluster-lod-decisions', (frame) =>
      resolveActiveBatchBuffer(frame, (batch) => batch.decisionsBuffer),
    );
    if (!decisions.ok) return decisions;
    const counters = builder.importBuffer('cluster-lod-counters', (frame) =>
      resolveActiveBatchBuffer(frame, (batch) => batch.countersBuffer),
    );
    if (!counters.ok) return counters;
    const cutBuffers = [decisions.value, counters.value];
    const cut = builder.addComputePass('cluster-lod-select/main/cut', {
      when: common.when,
      bufferWrites: cutBuffers,
      prepare,
      encode: (pass) => encodeCut(pass, prepared),
    });
    if (!cut.ok) return cut;
    return builder.addComputePass('cluster-lod-select/main/traverse-emit-finish', {
      when: common.when,
      bufferReads: cutBuffers,
      bufferWrites: [counters.value, drawPairHandle.value],
      encode: consumeCut,
    });
  }
  return builder.addComputePass('cluster-lod-select', {
    ...common,
    prepare,
    encode(pass) {
      encodeCut(pass, prepared);
      consumeCut(pass);
    },
  });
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
  hitRow: number,
  hierarchy: boolean,
): Uint8Array {
  DEBUG_DRAW_UBO_WORDS[0] = sceneRow >>> 0;
  DEBUG_DRAW_UBO_WORDS[1] = Math.max(3, Math.floor(vertexStrideBytes / 4)) >>> 0;
  DEBUG_DRAW_UBO_WORDS[2] = isFallback ? 1 : 0;
  DEBUG_DRAW_UBO_WORDS[3] = Math.max(1, maxLodLevel | 0) >>> 0;
  DEBUG_DRAW_UBO_WORDS[4] = firstIndex >>> 0;
  DEBUG_DRAW_UBO_WORDS[5] = firstDebugTri >>> 0;
  DEBUG_DRAW_UBO_WORDS[6] = hitRow;
  DEBUG_DRAW_UBO_WORDS[7] = hierarchy ? 1 : 0;
  return DEBUG_DRAW_UBO_BYTES;
}

function debugHitRow(
  draw: PreparedVisibilityRasterDraw | undefined,
  buffer: BufferId,
  offset: number,
): number {
  return draw?.indirectBuffer === buffer && draw.indirectByteOffset === offset
    ? draw.drawRowIndex + 1
    : 0;
}

function bindDebugDraw(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  draw: ClusterLodPreparedInstanceDraw,
  batch: ClusterLodBatchDispatchPlan,
  fallback: boolean,
  hitRow: number,
  hit: KernelGraphTextureHandle | undefined,
): BindingSetId {
  const uniform = res.writeUniform(
    packDebugRasterUniformScratch(
      draw.sceneRow,
      draw.vertexStrideBytes,
      fallback,
      draw.debugMaxLodLevel ?? batch.asset.maxLodLevel,
      fallback ? (draw.fallbackFirstIndex ?? 0) : draw.selectedFirstIndex,
      fallback ? 0 : draw.debugTriOffset,
      hitRow,
      batch.hierarchyTraverse !== undefined,
    ),
  );
  const set = res.beginBindingSet();
  set.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
  set.bindUniformSlice(1, uniform.offset, uniform.length);
  set.bindSceneObjects(2);
  set.bindMeshVertexBuffer(3, draw.meshId);
  set.bindBuffer(4, fallback ? draw.fallbackIndexBuffer : draw.selectedIndexBuffer);
  set.bindBuffer(5, batch.debugBufferForEmit);
  set.bindBuffer(6, batch.asset.clustersBuffer);
  if (hit) res.bindTexture(set, 7, hit);
  return set.finish();
}

export function addClusterLodDebugRasterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  renderScale?: number,
  hit?: KernelGraphTextureHandle,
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
  const batches = new Map<BufferId, ClusterLodBatchDispatchPlan>();
  const passRes = builder.addRasterPass('cluster-lod-debug-raster', {
    reads: hit ? [hit] : [],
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
      batches.clear();
      const plan = frame.clusterLodMainPlan;
      if (plan?.active !== true || plan.debugRasterShaderId === 0) return;
      for (const batch of plan.dispatches) batches.set(batch.drawPairsBuffer, batch);
      // VB appends selected and fallback phases in plan order, possibly skipping draws.
      // Match the actual indirect addresses, never derive a row from the plan ordinal.
      const winner = frame.visibilityBufferPlan?.active ? hit : undefined;
      const draws = winner ? frame.visibilityBufferPlan?.rasterDraws : undefined;
      let selected = 0;
      let fallback = 0;
      if (draws) {
        selected = draws.findIndex((d) => d.indirectBuffer !== undefined);
        fallback = draws.findIndex(
          (d) =>
            d.indirectByteOffset !== undefined &&
            d.indirectByteOffset % CLUSTER_LOD_DRAW_PAIR_BYTES === CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
        );
      }
      for (let i = 0; i < plan.draws.length; i++) {
        const d = plan.draws[i];
        if (d === undefined || d.fallbackOnly === true || d.drawPairBuffer === 0) continue;
        const batch = batches.get(d.drawPairBuffer);
        if (!batch?.emitDebugMeta) continue;
        const selectedRow = debugHitRow(
          draws?.[selected],
          d.drawPairBuffer,
          d.selectedDrawByteOffset,
        );
        const fallbackRow = debugHitRow(
          draws?.[fallback],
          d.drawPairBuffer,
          d.fallbackDrawByteOffset,
        );
        if (selectedRow) selected++;
        if (fallbackRow) fallback++;
        if (winner && !selectedRow && !fallbackRow) continue;
        pairs.push({
          selectedBg: bindDebugDraw(frame, res, d, batch, false, selectedRow, winner),
          fallbackBg: bindDebugDraw(frame, res, d, batch, true, fallbackRow, winner),
          drawPairBuffer: d.drawPairBuffer,
          selectedDrawByteOffset: d.selectedDrawByteOffset,
          fallbackDrawByteOffset: d.fallbackDrawByteOffset,
          stateBits:
            ((d.renderStateBits & ((0x3 << 3) | RENDER_STATE_FRONT_FACE_CW)) |
              RENDER_STATE_DEPTH_GREATER_EQUAL) >>>
            0,
        });
      }
      batches.clear();
    },
    encode(pass, frame) {
      const plan = frame.clusterLodMainPlan;
      if (plan?.active !== true || plan.debugRasterShaderId === 0 || pairs.length === 0) return;
      const shader =
        hit && frame.visibilityBufferPlan?.active
          ? plan.debugHitShaderId
          : plan.debugRasterShaderId;
      if (!shader) return;
      applyPassViewportScissor(pass, frame);
      let curBits = -1;
      for (let i = 0; i < pairs.length; i++) {
        const p = pairs[i];
        if (p === undefined) continue;
        if (p.stateBits !== curBits) {
          curBits = p.stateBits;
          pass.setShaderPipeline(shader, p.stateBits, 1, 0);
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
