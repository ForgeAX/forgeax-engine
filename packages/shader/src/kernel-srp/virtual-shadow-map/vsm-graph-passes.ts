// RenderGraph subphase builder for optional WebGPU multi-level Virtual Shadow Maps (VSM):
// vsm-prepare-invalidate -> vsm-mark-pages -> vsm-allocate-pages -> vsm-clear-slots
// -> vsm-cull-casters -> vsm-raster -> vsm-directional-projection (+ optional vsm-debug-viewport).
// Allocates zero graph nodes, buffers, or temporary textures when `topology.virtualShadowMap !== true`.

import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, MeshId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import { applyPassViewportScissor, type DeferredGBufferTargets } from '../standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import type { PreparedVirtualShadowMapPlan, VsmRasterMeshLayoutSpec } from './vsm-controller.js';
import { VSM_RASTER_DRAW_UNIFORM_STRIDE } from './vsm-raster-projection-wgsl.js';
import { VSM_TABLE_ENTRIES, VSM_WINDOW_TEXELS } from './vsm-types.js';

interface ImportedVsmBuffers {
  readonly pageTable: KernelGraphBufferHandle;
  readonly pageFlags: KernelGraphBufferHandle;
  readonly slotMeta: KernelGraphBufferHandle;
  readonly depthPool: KernelGraphBufferHandle;
  readonly staticDepthPool: KernelGraphBufferHandle;
  readonly counters: KernelGraphBufferHandle;
  readonly workLists: KernelGraphBufferHandle;
  readonly windows: KernelGraphBufferHandle;
  readonly clearIndirect: KernelGraphBufferHandle;
  readonly regularIndirect: KernelGraphBufferHandle;
  readonly clusterIndirect: KernelGraphBufferHandle;
}

const isVsmFrameActive = (frame: KernelStandardPipelineFrame): boolean =>
  !frame.compositeOnly && frame.virtualShadowMapPlan?.active === true;

const DYN_OFFSET_SCRATCH = new Uint32Array(1);

function importVsmGraphBuffers(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<ImportedVsmBuffers, KernelError> {
  const zero = 0 as BufferId;
  const pageTable = builder.importBuffer(
    'vsm-page-table',
    (f) => f.virtualShadowMapPlan?.pageTableBuffer ?? zero,
  );
  if (!pageTable.ok) return pageTable;
  const pageFlags = builder.importBuffer(
    'vsm-page-flags',
    (f) => f.virtualShadowMapPlan?.pageFlagsBuffer ?? zero,
  );
  if (!pageFlags.ok) return pageFlags;
  const slotMeta = builder.importBuffer(
    'vsm-slot-meta',
    (f) => f.virtualShadowMapPlan?.slotMetaBuffer ?? zero,
  );
  if (!slotMeta.ok) return slotMeta;
  const depthPool = builder.importBuffer(
    'vsm-depth-pool',
    (f) => f.virtualShadowMapPlan?.depthPoolBuffer ?? zero,
  );
  if (!depthPool.ok) return depthPool;
  const staticDepthPool = builder.importBuffer(
    'vsm-static-depth-pool',
    (f) =>
      f.virtualShadowMapPlan?.staticDepthPoolBuffer ??
      f.virtualShadowMapPlan?.depthPoolBuffer ??
      zero,
  );
  if (!staticDepthPool.ok) return staticDepthPool;
  const counters = builder.importBuffer(
    'vsm-counters',
    (f) => f.virtualShadowMapPlan?.countersBuffer ?? zero,
  );
  if (!counters.ok) return counters;
  const workLists = builder.importBuffer(
    'vsm-work-lists',
    (f) => f.virtualShadowMapPlan?.workListsBuffer ?? zero,
  );
  if (!workLists.ok) return workLists;
  const windows = builder.importBuffer(
    'vsm-windows',
    (f) => f.virtualShadowMapPlan?.windowsBuffer ?? zero,
  );
  if (!windows.ok) return windows;
  const clearIndirect = builder.importBuffer(
    'vsm-clear-indirect',
    (f) => f.virtualShadowMapPlan?.clearIndirectBuffer ?? zero,
  );
  if (!clearIndirect.ok) return clearIndirect;
  const regularIndirect = builder.importBuffer(
    'vsm-regular-indirect',
    (f) => f.virtualShadowMapPlan?.regularIndirectArgsBuffer ?? zero,
  );
  if (!regularIndirect.ok) return regularIndirect;
  const clusterIndirect = builder.importBuffer(
    'vsm-cluster-indirect',
    (f) => f.virtualShadowMapPlan?.clusterIndirectArgsBuffer ?? zero,
  );
  if (!clusterIndirect.ok) return clusterIndirect;
  return ok({
    pageTable: pageTable.value,
    pageFlags: pageFlags.value,
    slotMeta: slotMeta.value,
    depthPool: depthPool.value,
    staticDepthPool: staticDepthPool.value,
    counters: counters.value,
    workLists: workLists.value,
    windows: windows.value,
    clearIndirect: clearIndirect.value,
    regularIndirect: regularIndirect.value,
    clusterIndirect: clusterIndirect.value,
  });
}

function receiverTextures(gbuffer: DeferredGBufferTargets | undefined) {
  if (!gbuffer) return [];
  return [
    gbuffer.normalPacked,
    gbuffer.specular,
    gbuffer.context ?? gbuffer.albedo,
    ...(gbuffer.receiver ? [gbuffer.receiver] : []),
  ];
}

function addVsmPrepareAndMarkPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  bufs: ImportedVsmBuffers,
  depthView: KernelGraphTextureRef,
  dgbuf: DeferredGBufferTargets | undefined,
  targets: KernelPipelineTargets | undefined,
): Result<void, KernelError> {
  let prepBg: BindingSetId = 0 as BindingSetId;
  const prepRes = builder.addComputePass('vsm-prepare-invalidate', {
    when: isVsmFrameActive,
    bufferWrites: [bufs.pageTable, bufs.pageFlags, bufs.slotMeta, bufs.counters, bufs.windows],
    prepare(frame, res) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.frameUniformBuffer);
      b.bindBuffer(1, plan.invalidRectsBuffer);
      b.bindBuffer(2, plan.pageTableBuffer);
      b.bindBuffer(3, plan.pageFlagsBuffer);
      b.bindBuffer(4, plan.slotMetaBuffer);
      b.bindBuffer(5, plan.countersBuffer);
      b.bindBuffer(6, plan.windowsBuffer);
      prepBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || prepBg === 0) return;
      const pageWgs = Math.ceil((plan.tableEntries ?? VSM_TABLE_ENTRIES) / 64);
      pass.dispatch(plan.shaders.resetPages, prepBg, 0, 0, pageWgs, 1, 1);
      if (!plan.uncachedFullReset) {
        if (plan.diagnostics.invalidRectCount > 0) {
          pass.dispatch(plan.shaders.applyInvalidations, prepBg, 0, 0, pageWgs, 1, 1);
        }
        const slotWgs = Math.max(1, Math.ceil(plan.maxPhysicalPages / 64));
        pass.dispatch(plan.shaders.shiftSlots, prepBg, 0, 0, slotWgs, 1, 1);
      }
    },
  });
  if (!prepRes.ok) return prepRes;

  let coarseBg = 0 as BindingSetId;
  let coarseShader: ShaderProgramId | undefined;
  let markBg: BindingSetId = 0 as BindingSetId;
  return builder.addComputePass('vsm-mark-pages', {
    when: isVsmFrameActive,
    textureReads: [depthView, ...receiverTextures(dgbuf)],
    bufferReads: [bufs.pageFlags],
    bufferWrites: [bufs.pageFlags],
    prepare(frame, res) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
      b.bindBuffer(1, plan.frameUniformBuffer);
      res.bindTexture(b, 2, depthView);
      if (dgbuf) {
        res.bindTexture(b, 3, dgbuf.normalPacked);
        res.bindTexture(b, 4, dgbuf.specular);
        res.bindTexture(b, 5, dgbuf.context ?? dgbuf.albedo);
        res.bindTexture(b, 6, dgbuf.receiver ?? dgbuf.normalPacked);
      }
      b.bindBuffer(7, plan.pageFlagsBuffer);
      markBg = b.finish();
      // Volume features are installed downstream. Resolve their demand from
      // this graph on each frame, including light and medium changes.
      const request = targets?.extraMeta?.['vsm-mark-coarse'] as
        | (() => ShaderProgramId | undefined)
        | undefined;
      coarseShader = request?.();
      if (coarseShader !== undefined) {
        const coarse = res.beginBindingSet();
        coarse.bindBuffer(0, plan.frameUniformBuffer);
        coarse.bindBuffer(1, plan.pageFlagsBuffer);
        coarseBg = coarse.finish();
      }
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || markBg === 0) return;
      const wgX = Math.max(1, Math.ceil(plan.projectedWidth / 8));
      const wgY = Math.max(1, Math.ceil(plan.projectedHeight / 8));
      pass.dispatch(plan.shaders.markPages, markBg, 0, 0, wgX, wgY, 1);
      if (coarseShader !== undefined && coarseBg !== 0) {
        pass.dispatch(coarseShader, coarseBg, 0, 0, 1, 1, 1);
      }
    },
  });
}

function addVsmAllocateAndClearPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  bufs: ImportedVsmBuffers,
): Result<void, KernelError> {
  let allocBg: BindingSetId = 0 as BindingSetId;
  const allocRes = builder.addComputePass('vsm-allocate-pages', {
    when: isVsmFrameActive,
    bufferReads: [bufs.pageFlags, bufs.slotMeta, bufs.counters],
    bufferWrites: [
      bufs.pageTable,
      bufs.pageFlags,
      bufs.slotMeta,
      bufs.counters,
      bufs.workLists,
      bufs.windows,
      bufs.clearIndirect,
    ],
    prepare(frame, res) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.frameUniformBuffer);
      b.bindBuffer(1, plan.pageTableBuffer);
      b.bindBuffer(2, plan.pageFlagsBuffer);
      b.bindBuffer(3, plan.slotMetaBuffer);
      b.bindBuffer(4, plan.countersBuffer);
      b.bindBuffer(5, plan.workListsBuffer);
      b.bindBuffer(6, plan.windowsBuffer);
      b.bindBuffer(7, plan.clearIndirectBuffer);
      allocBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || allocBg === 0) return;
      if (!plan.uncachedFullReset) {
        const slotWgs = Math.max(1, Math.ceil(plan.maxPhysicalPages / 64));
        pass.dispatch(plan.shaders.classifyResident, allocBg, 0, 0, slotWgs, 1, 1);
      }
      pass.dispatch(plan.shaders.pairMissing, allocBg, 0, 0, 1, 1, 1);
      pass.dispatch(plan.shaders.finalizeWindows, allocBg, 0, 0, 1, 1, 1);
    },
  });
  if (!allocRes.ok) return allocRes;

  let clearBg: BindingSetId = 0 as BindingSetId;
  let clearUseSeparate = false;
  return builder.addComputePass('vsm-clear-slots', {
    when: isVsmFrameActive,
    bufferReads: [bufs.counters, bufs.workLists, bufs.slotMeta, bufs.pageFlags, bufs.clearIndirect],
    bufferWrites: [bufs.depthPool, bufs.staticDepthPool],
    prepare(frame, res) {
      clearBg = 0 as BindingSetId;
      clearUseSeparate = false;
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const useSep = plan.separateStaticCache === true && plan.staticDepthPoolBuffer !== undefined;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.frameUniformBuffer);
      b.bindBuffer(1, plan.countersBuffer);
      b.bindBuffer(2, plan.workListsBuffer);
      if (useSep) {
        b.bindBuffer(3, plan.slotMetaBuffer);
        b.bindBuffer(4, plan.pageFlagsBuffer);
        b.bindBuffer(5, plan.staticDepthPoolBuffer as BufferId);
        b.bindBuffer(6, plan.depthPoolBuffer);
        clearUseSeparate = true;
      } else {
        b.bindBuffer(3, plan.depthPoolBuffer);
      }
      clearBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || clearBg === 0) return;
      const shader = clearUseSeparate
        ? plan.shaders.initDirtySlotsSeparate
        : plan.shaders.clearDirtySlots;
      pass.dispatchIndirect(shader, clearBg, plan.clearIndirectBuffer, 0);
    },
  });
}

function addVsmCullCastersPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  bufs: ImportedVsmBuffers,
): Result<void, KernelError> {
  let regCullBg: BindingSetId = 0 as BindingSetId;
  const clusterEmitBgs: BindingSetId[] = [];
  const clusterFinishBgs: BindingSetId[] = [];

  return builder.addComputePass('vsm-cull-casters', {
    when: isVsmFrameActive,
    bufferReads: [bufs.windows, bufs.pageFlags, bufs.pageTable, bufs.slotMeta],
    bufferWrites: [
      bufs.regularIndirect,
      bufs.clusterIndirect,
      bufs.pageTable,
      bufs.pageFlags,
      bufs.slotMeta,
      bufs.counters,
    ],
    prepare(frame, res) {
      regCullBg = 0 as BindingSetId;
      clusterEmitBgs.length = 0;
      clusterFinishBgs.length = 0;
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;

      if (plan.regularCasterCount > 0) {
        const rb = res.beginBindingSet();
        rb.bindBuffer(0, plan.frameUniformBuffer);
        rb.bindBuffer(1, plan.regularCastersBuffer);
        rb.bindBuffer(2, plan.windowsBuffer);
        rb.bindBuffer(3, plan.pageFlagsBuffer);
        rb.bindBuffer(4, plan.regularIndirectArgsBuffer);
        rb.bindBuffer(5, plan.countersBuffer);
        regCullBg = rb.finish();
      }

      for (const cb of plan.clusterBatches) {
        const cullSlice = res.writeUniform(cb.cullUniformBytes);
        const eb = res.beginBindingSet();
        eb.bindBuffer(0, plan.frameUniformBuffer);
        eb.bindUniformSlice(1, cullSlice.offset, cullSlice.length);
        eb.bindBuffer(2, cb.batch.selectParamsBuffer);
        eb.bindBuffer(3, cb.batch.asset.clustersBuffer);
        eb.bindBuffer(4, cb.batch.asset.sourceIndicesBuffer);
        eb.bindBuffer(5, cb.batch.orthographicErrorsBuffer);
        eb.bindBuffer(6, plan.windowsBuffer);
        eb.bindBuffer(7, plan.pageFlagsBuffer);
        eb.bindBuffer(8, plan.clusterWindowCountersBuffer);
        eb.bindBuffer(9, plan.clusterWindowIndicesBuffer);
        clusterEmitBgs.push(eb.finish());

        const fb = res.beginBindingSet();
        fb.bindBuffer(0, plan.frameUniformBuffer);
        fb.bindUniformSlice(1, cullSlice.offset, cullSlice.length);
        fb.bindBuffer(2, plan.windowsBuffer);
        fb.bindBuffer(3, plan.clusterWindowCountersBuffer);
        fb.bindBuffer(4, plan.clusterIndirectArgsBuffer);
        fb.bindBuffer(5, plan.pageTableBuffer);
        fb.bindBuffer(6, plan.pageFlagsBuffer);
        fb.bindBuffer(7, plan.slotMetaBuffer);
        fb.bindBuffer(8, plan.countersBuffer);
        clusterFinishBgs.push(fb.finish());
      }
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      for (let i = 0; i < plan.clusterBatches.length; i++) {
        const cb = plan.clusterBatches[i];
        const emitBg = clusterEmitBgs[i];
        if (!cb || !emitBg) continue;
        const pairCount = cb.batch.batchSize * plan.maxRasterWindows;
        const pairWgs = Math.max(1, Math.ceil(pairCount / 64));
        pass.dispatch(plan.shaders.initClusterWindows, emitBg, 0, 0, pairWgs, 1, 1);
      }
      for (let i = 0; i < plan.clusterBatches.length; i++) {
        const cb = plan.clusterBatches[i];
        const emitBg = clusterEmitBgs[i];
        if (!cb || !emitBg) continue;
        const clWgs = Math.max(1, Math.ceil(cb.batch.asset.tables.clusterCount / 64));
        const instanceCount = cb.batch.batchSize;
        pass.dispatch(plan.shaders.countClustersWindow, emitBg, 0, 0, clWgs, instanceCount, 1);
      }
      for (let i = 0; i < plan.clusterBatches.length; i++) {
        const cb = plan.clusterBatches[i];
        const emitBg = clusterEmitBgs[i];
        if (!cb || !emitBg) continue;
        const instanceWgs = Math.max(1, Math.ceil(cb.batch.batchSize / 64));
        pass.dispatch(plan.shaders.reserveClustersWindow, emitBg, 0, 0, instanceWgs, 1, 1);
      }
      for (let i = 0; i < plan.clusterBatches.length; i++) {
        const cb = plan.clusterBatches[i];
        const emitBg = clusterEmitBgs[i];
        if (!cb || !emitBg) continue;
        const clWgs = Math.max(1, Math.ceil(cb.batch.asset.tables.clusterCount / 64));
        const instanceCount = cb.batch.batchSize;
        pass.dispatch(plan.shaders.cullClustersWindow, emitBg, 0, 0, clWgs, instanceCount, 1);
      }
      for (let i = 0; i < plan.clusterBatches.length; i++) {
        const cb = plan.clusterBatches[i];
        const finBg = clusterFinishBgs[i];
        if (!cb || !finBg) continue;
        const instanceWgs = Math.max(1, Math.ceil(cb.batch.batchSize / 64));
        pass.dispatch(plan.shaders.finishClustersWindow, finBg, 0, 0, instanceWgs, 1, 1);
      }
      // Regular casters must see only pages that survived cluster rollback.
      if (plan.regularCasterCount > 0 && regCullBg !== 0) {
        const wgX = Math.max(1, Math.ceil(plan.regularCasterCount / 64));
        pass.dispatch(plan.shaders.cullRegularCasters, regCullBg, 0, 0, wgX, 1, 1);
      }
    },
  });
}

const VSM_CLUSTER_LAYOUT: VsmRasterMeshLayoutSpec = {
  key: 'cluster',
  masked: false,
  cluster: true,
  vertexLayoutId: 0,
  layouts: [],
};

const VSM_REFERENCE_LAYOUT: VsmRasterMeshLayoutSpec = {
  ...VSM_CLUSTER_LAYOUT,
  key: 'cluster-references',
  cluster: 'references',
};

interface PreparedRasterItem {
  readonly references?: boolean;
  readonly shaderId: ShaderProgramId;
  readonly stateBits: number;
  readonly vertexLayoutId: number;
  readonly isStatic: boolean;
  readonly group1Bg: BindingSetId;
  readonly group2Bg?: BindingSetId | undefined;
  readonly drawUniformByteOffset: number;
  readonly meshId: MeshId;
  readonly rawIndexBuffer: BufferId | undefined;
  readonly isUint32Index: boolean;
  readonly indirectBuffer: BufferId;
  readonly indirectByteOffset: number;
}

function buildRasterDrawItems(
  plan: PreparedVirtualShadowMapPlan,
  res: Parameters<
    NonNullable<
      Parameters<
        KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
      >[1]['prepare']
    >
  >[1],
  maskedBgCache: Map<string, BindingSetId>,
  out: PreparedRasterItem[],
): void {
  out.length = 0;
  maskedBgCache.clear();
  if (plan.totalRasterDrawCount === 0) return;

  let opaqueGroup1Bg: BindingSetId = 0 as BindingSetId;
  const getOpaqueBg = (): BindingSetId => {
    if (opaqueGroup1Bg !== 0) return opaqueGroup1Bg;
    const b1 = res.beginBindingSet();
    b1.bindBuffer(0, plan.rasterDrawsBuffer, 0);
    opaqueGroup1Bg = b1.finish();
    return opaqueGroup1Bg;
  };

  let skinnedOpaqueGroup1Bg: BindingSetId = 0 as BindingSetId;
  const getSkinnedOpaqueBg = (): BindingSetId => {
    if (skinnedOpaqueGroup1Bg !== 0) return skinnedOpaqueGroup1Bg;
    const b1 = res.beginBindingSet();
    b1.bindBuffer(0, plan.rasterDrawsBuffer, 0);
    b1.bindSceneSkinJoints(1);
    skinnedOpaqueGroup1Bg = b1.finish();
    return skinnedOpaqueGroup1Bg;
  };

  const getMaskedBg = (texId: number, samplerId: number, skinned: boolean): BindingSetId => {
    const key = `${skinned ? 'sk' : 'st'}:${texId}:${samplerId}`;
    const existing = maskedBgCache.get(key);
    if (existing !== undefined) return existing;
    const b1 = res.beginBindingSet();
    b1.bindBuffer(0, plan.rasterDrawsBuffer, 0);
    b1.bindTexture(1, texId as never);
    b1.bindSampler(2, samplerId as never);
    if (skinned) b1.bindSceneSkinJoints(3);
    const created = b1.finish();
    maskedBgCache.set(key, created);
    return created;
  };

  const getCustomMatGroup1Bg = (matId: number): BindingSetId => {
    const key = `cm:${matId}`;
    const existing = maskedBgCache.get(key);
    if (existing !== undefined) return existing;
    const b1 = res.beginBindingSet();
    b1.bindMaterialSlot(0, matId as never, 0);
    b1.bindMaterialSlot(1, matId as never, 1);
    b1.bindMaterialSlot(2, matId as never, 2);
    const created = b1.finish();
    maskedBgCache.set(key, created);
    return created;
  };

  let drawCursor = 0;
  for (let c = 0; c < plan.regularDraws.length; c++) {
    const rd = plan.regularDraws[c];
    if (!rd) continue;
    const drawIdx = drawCursor++;
    const shaderId = plan.shaders.resolveRasterShader(rd.rasterLayout);
    if (shaderId === 0) continue;
    const isCustom = rd.customMaterialId !== undefined;
    const group1Bg = isCustom
      ? getCustomMatGroup1Bg(rd.customMaterialId as number)
      : rd.masked
        ? getMaskedBg(rd.baseColorTexId, rd.samplerId, rd.skinned)
        : rd.skinned
          ? getSkinnedOpaqueBg()
          : getOpaqueBg();
    const group2Bg = isCustom ? (rd.skinned ? getSkinnedOpaqueBg() : getOpaqueBg()) : undefined;
    out.push({
      shaderId,
      stateBits: rd.renderStateBits,
      vertexLayoutId: rd.rasterLayout.vertexLayoutId,
      isStatic: rd.isStatic,
      group1Bg,
      ...(group2Bg !== undefined ? { group2Bg } : {}),
      drawUniformByteOffset: drawIdx * VSM_RASTER_DRAW_UNIFORM_STRIDE,
      meshId: rd.meshId,
      rawIndexBuffer: undefined,
      isUint32Index: rd.isUint32Index,
      indirectBuffer: plan.regularIndirectArgsBuffer,
      indirectByteOffset: rd.casterIndex * 20,
    });
  }

  if (plan.clusterBatches.length === 0) return;
  for (const cb of plan.clusterBatches) {
    const shaderId = plan.shaders.resolveRasterShader(
      cb.references ? VSM_REFERENCE_LAYOUT : VSM_CLUSTER_LAYOUT,
    );
    if (shaderId === 0) throw new Error('VSM cluster raster shader unavailable');
    const b1 = res.beginBindingSet();
    b1.bindBuffer(0, plan.rasterDrawsBuffer, 0);
    b1.bindMeshVertexBuffer(1, cb.batch.asset.meshId);
    if (cb.references) {
      b1.bindBuffer(2, plan.clusterWindowIndicesBuffer);
      b1.bindBuffer(3, cb.batch.asset.sourceIndicesBuffer);
    }
    const group1Bg = b1.finish();
    const instanceBase = cb.baseDrawOffsetU32 / plan.maxRasterWindows;
    for (let inst = 0; inst < cb.instanceDraws.length; inst++) {
      const id = cb.instanceDraws[inst];
      if (!id) continue;
      out.push({
        shaderId,
        stateBits: id.renderStateBits,
        vertexLayoutId: 0,
        isStatic: cb.isStaticBatch,
        group1Bg,
        drawUniformByteOffset: drawCursor++ * VSM_RASTER_DRAW_UNIFORM_STRIDE,
        meshId: id.meshId,
        rawIndexBuffer: plan.clusterWindowIndicesBuffer,
        references: cb.references,
        isUint32Index: true,
        indirectBuffer: plan.clusterIndirectArgsBuffer,
        indirectByteOffset: (instanceBase + inst) * 20,
      });
    }
  }
}

function addVsmRasterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  bufs: ImportedVsmBuffers,
): Result<void, KernelError> {
  const dummyTexRes = builder.createTexture('vsm-raster-window-dummy', {
    format: 'r8unorm',
    width: VSM_WINDOW_TEXELS,
    height: VSM_WINDOW_TEXELS,
  });
  if (!dummyTexRes.ok) return dummyTexRes;

  let sharedGroup0: BindingSetId = 0 as BindingSetId;
  let sharedGroup0Static: BindingSetId = 0 as BindingSetId;
  const drawItems: PreparedRasterItem[] = [];
  const maskedBgCache = new Map<string, BindingSetId>();

  return builder.addRasterPass('vsm-raster', {
    when: (frame) =>
      isVsmFrameActive(frame) &&
      ((frame.virtualShadowMapPlan?.regularCasterCount ?? 0) > 0 ||
        (frame.virtualShadowMapPlan?.totalClusterWindowPairs ?? 0) > 0),
    bufferReads: [
      bufs.windows,
      bufs.pageTable,
      bufs.pageFlags,
      bufs.regularIndirect,
      bufs.clusterIndirect,
      bufs.depthPool,
      bufs.staticDepthPool,
    ],
    colorAttachments: [
      {
        target: dummyTexRes.value,
        loadOp: 'clear',
        storeOp: 'discard',
        clearColor: [0, 0, 0, 0],
      },
    ],
    prepare(frame, res) {
      sharedGroup0 = 0 as BindingSetId;
      sharedGroup0Static = 0 as BindingSetId;
      drawItems.length = 0;
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b0 = res.beginBindingSet();
      b0.bindBuffer(0, plan.frameUniformBuffer);
      b0.bindSceneObjects(1);
      b0.bindBuffer(2, plan.windowsBuffer);
      b0.bindBuffer(3, plan.pageTableBuffer);
      b0.bindBuffer(4, plan.pageFlagsBuffer);
      b0.bindBuffer(5, plan.depthPoolBuffer);
      b0.bindBuffer(6, plan.regularIndirectArgsBuffer);
      sharedGroup0 = b0.finish();
      if (plan.separateStaticCache === true && plan.staticDepthPoolBuffer !== undefined) {
        const bs = res.beginBindingSet();
        bs.bindBuffer(0, plan.frameUniformBuffer);
        bs.bindSceneObjects(1);
        bs.bindBuffer(2, plan.windowsBuffer);
        bs.bindBuffer(3, plan.pageTableBuffer);
        bs.bindBuffer(4, plan.pageFlagsBuffer);
        bs.bindBuffer(5, plan.staticDepthPoolBuffer);
        bs.bindBuffer(6, plan.regularIndirectArgsBuffer);
        sharedGroup0Static = bs.finish();
      } else {
        sharedGroup0Static = sharedGroup0;
      }
      buildRasterDrawItems(plan, res, maskedBgCache, drawItems);
    },
    encode(pass) {
      if (sharedGroup0 === 0 || drawItems.length === 0) return;
      pass.setViewport(0, 0, VSM_WINDOW_TEXELS, VSM_WINDOW_TEXELS, 0, 1);
      pass.setScissor(0, 0, VSM_WINDOW_TEXELS, VSM_WINDOW_TEXELS);

      let curShader: ShaderProgramId | 0 = 0;
      let curState = -1;
      let curLayout = -1;
      let curGroup0: BindingSetId = 0 as BindingSetId;
      let curMesh: MeshId | -1 = -1;
      let curIbKey = '';

      for (let i = 0; i < drawItems.length; i++) {
        const it = drawItems[i];
        if (!it) continue;
        if (
          it.shaderId !== curShader ||
          it.stateBits !== curState ||
          it.vertexLayoutId !== curLayout
        ) {
          curShader = it.shaderId;
          curState = it.stateBits;
          curLayout = it.vertexLayoutId;
          pass.setShaderPipeline(it.shaderId, it.stateBits, 1, it.vertexLayoutId);
          curGroup0 = 0 as BindingSetId;
          curMesh = -1;
        }
        const targetGroup0 = it.isStatic ? sharedGroup0Static : sharedGroup0;
        if (curGroup0 !== targetGroup0) {
          pass.setBindGroup(0, targetGroup0);
          curGroup0 = targetGroup0;
        }
        DYN_OFFSET_SCRATCH[0] = it.drawUniformByteOffset >>> 0;
        if (it.group2Bg !== undefined) {
          pass.setBindGroup(1, it.group1Bg);
          pass.setBindGroup(2, it.group2Bg, DYN_OFFSET_SCRATCH);
        } else {
          pass.setBindGroup(1, it.group1Bg, DYN_OFFSET_SCRATCH);
        }
        if (it.references) {
          pass.drawIndirect(it.indirectBuffer, it.indirectByteOffset);
          continue;
        }
        if (it.rawIndexBuffer === undefined && it.meshId !== curMesh) {
          curMesh = it.meshId;
          pass.setVertexBuffer(0, it.meshId, 0);
        }
        const nextIbKey =
          it.rawIndexBuffer !== undefined
            ? `raw:${it.rawIndexBuffer}`
            : `mesh:${it.meshId}:${it.isUint32Index ? 1 : 0}`;
        if (nextIbKey !== curIbKey) {
          curIbKey = nextIbKey;
          if (it.rawIndexBuffer !== undefined) {
            pass.setIndexBuffer(it.rawIndexBuffer, true, 0, true);
          } else {
            pass.setIndexBuffer(it.meshId, it.isUint32Index, 0, false);
          }
        }
        pass.drawIndexedIndirect(it.indirectBuffer, it.indirectByteOffset);
      }
    },
  });
}

export function addVirtualShadowMapPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  virtualShadowMapEnabled: boolean,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
  extent: { readonly width?: number; readonly height?: number; readonly scale?: number },
  targets?: KernelPipelineTargets,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (!virtualShadowMapEnabled) return ok(undefined);

  const bufsRes = importVsmGraphBuffers(builder);
  if (!bufsRes.ok) return bufsRes;
  const bufs = bufsRes.value;
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });

  targets?.setExtraBuffer?.('vsm-page-table', bufs.pageTable);
  targets?.setExtraBuffer?.('vsm-page-flags', bufs.pageFlags);
  targets?.setExtraBuffer?.('vsm-depth-pool', bufs.depthPool);
  const markRes = addVsmPrepareAndMarkPasses(builder, bufs, depthView, dgbuf, targets);
  if (!markRes.ok) return markRes;
  const allocRes = addVsmAllocateAndClearPasses(builder, bufs);
  if (!allocRes.ok) return allocRes;
  const cullRes = addVsmCullCastersPass(builder, bufs);
  if (!cullRes.ok) return cullRes;
  const rasterRes = addVsmRasterPass(builder, bufs);
  if (!rasterRes.ok) return rasterRes;

  let mergeBg: BindingSetId = 0 as BindingSetId;
  const mergeRes = builder.addComputePass('vsm-merge-static-slots', {
    when: (frame) =>
      isVsmFrameActive(frame) &&
      frame.virtualShadowMapPlan?.separateStaticCache === true &&
      frame.virtualShadowMapPlan.staticDepthPoolBuffer !== undefined,
    bufferReads: [
      bufs.counters,
      bufs.workLists,
      bufs.slotMeta,
      bufs.pageFlags,
      bufs.staticDepthPool,
      bufs.clearIndirect,
    ],
    bufferWrites: [bufs.depthPool],
    prepare(frame, res) {
      mergeBg = 0 as BindingSetId;
      const plan = frame.virtualShadowMapPlan;
      if (!plan?.staticDepthPoolBuffer) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.frameUniformBuffer);
      b.bindBuffer(1, plan.countersBuffer);
      b.bindBuffer(2, plan.workListsBuffer);
      b.bindBuffer(3, plan.slotMetaBuffer);
      b.bindBuffer(4, plan.pageFlagsBuffer);
      b.bindBuffer(5, plan.staticDepthPoolBuffer);
      b.bindBuffer(6, plan.depthPoolBuffer);
      mergeBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || mergeBg === 0) return;
      pass.dispatchIndirect(plan.shaders.mergeStaticSlots, mergeBg, plan.clearIndirectBuffer, 0);
    },
  });
  if (!mergeRes.ok) return mergeRes;

  const projTexRes = builder.createTexture('vsm-projected-shadow', {
    format: 'rgba8unorm',
    ...extent,
  });
  if (!projTexRes.ok) return projTexRes;

  let projBg: BindingSetId = 0 as BindingSetId;
  const projPassRes = builder.addRasterPass('vsm-directional-projection', {
    when: isVsmFrameActive,
    reads: [
      depthView,
      ...receiverTextures(dgbuf),
      ...(contactMask !== undefined ? [contactMask] : []),
    ],
    bufferReads: [bufs.pageTable, bufs.pageFlags, bufs.depthPool, bufs.counters],
    colorAttachments: [
      {
        target: projTexRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [1, 1, 1, 0],
      },
    ],
    prepare(frame, res) {
      projBg = 0 as BindingSetId;
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
      b.bindBuffer(1, plan.frameUniformBuffer);
      res.bindTexture(b, 2, depthView);
      if (dgbuf) {
        res.bindTexture(b, 3, dgbuf.normalPacked);
        res.bindTexture(b, 4, dgbuf.specular);
        res.bindTexture(b, 5, dgbuf.context ?? dgbuf.albedo);
        res.bindTexture(b, 6, dgbuf.receiver ?? dgbuf.normalPacked);
      }
      if (contactMask !== undefined) {
        res.bindTexture(b, 7, contactMask);
      } else {
        b.bindTexture(7, frame.defaultWhiteTexture);
      }
      b.bindBuffer(8, plan.pageTableBuffer);
      b.bindBuffer(9, plan.pageFlagsBuffer);
      b.bindBuffer(10, plan.depthPoolBuffer);
      b.bindBuffer(11, plan.countersBuffer);
      projBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || projBg === 0) return;
      applyPassViewportScissor(pass, frame);
      pass.setShaderPipeline(plan.shaders.directionalProjection, 0, 1, 0);
      pass.setBindGroup(0, projBg);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!projPassRes.ok) return projPassRes;

  let copyProjBg: BindingSetId = 0 as BindingSetId;
  const copyProjRes = builder.addComputePass('vsm-copy-projected-shadow', {
    when: (frame) =>
      isVsmFrameActive(frame) &&
      (frame.virtualShadowMapPlan?.projectedShadowReadbackBuffer ?? 0) !== 0,
    textureReads: [projTexRes.value],
    prepare(frame, res) {
      copyProjBg = 0 as BindingSetId;
      const plan = frame.virtualShadowMapPlan;
      if (!plan || plan.projectedShadowReadbackBuffer === 0) return;
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, projTexRes.value);
      b.bindBuffer(1, plan.projectedShadowReadbackBuffer);
      copyProjBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || copyProjBg === 0 || plan.projectedWidth <= 0 || plan.projectedHeight <= 0) {
        return;
      }
      pass.dispatch(
        plan.shaders.copyProjectedShadow,
        copyProjBg,
        0,
        0,
        Math.ceil(plan.projectedWidth / 8),
        Math.ceil(plan.projectedHeight / 8),
        1,
      );
    },
  });
  if (!copyProjRes.ok) return copyProjRes;
  return ok(projTexRes.value);
}

export function addVirtualShadowMapDebugViewportPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  destination: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  vsmProjectedShadow: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  let dbgBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('vsm-debug-viewport', {
    when: (frame) => isVsmFrameActive(frame) && frame.virtualShadowMapPlan?.debugMode !== undefined,
    reads: [depthView, dgbuf.normalPacked, vsmProjectedShadow],
    colorAttachments: [
      {
        target: destination,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0.03, 0.04, 0.06, 1],
      },
    ],
    prepare(frame, res) {
      dbgBg = 0 as BindingSetId;
      const plan = frame.virtualShadowMapPlan;
      if (!plan) return;
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
      b.bindBuffer(1, plan.frameUniformBuffer);
      res.bindTexture(b, 2, depthView);
      res.bindTexture(b, 3, dgbuf.normalPacked);
      res.bindTexture(b, 4, vsmProjectedShadow);
      b.bindBuffer(5, plan.pageTableBuffer);
      b.bindBuffer(6, plan.pageFlagsBuffer);
      b.bindBuffer(7, plan.slotMetaBuffer);
      dbgBg = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.virtualShadowMapPlan;
      if (!plan || dbgBg === 0) return;
      applyPassViewportScissor(pass, frame);
      pass.setShaderPipeline(plan.shaders.debugViewport, 0, 1, 0);
      pass.setBindGroup(0, dbgBg);
      pass.draw(3, 1, 0, 0);
    },
  });
}
