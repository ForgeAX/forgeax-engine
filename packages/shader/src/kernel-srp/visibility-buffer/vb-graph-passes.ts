// RenderGraph subphase builder for Visibility Buffer v1 in Compact Deferred:
// visibility-init -> visibility-raster -> material-bin-count -> material-bin-reserve
// -> material-bin-scatter -> shade-compact-gbuffer.

import type {
  KernelGraphBufferHandle,
  KernelGraphColorAttachment,
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, MeshId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type { KernelStandardGraphTopology } from '../standard-graph-passes.js';
import {
  applyPassViewportScissor,
  type DeferredGBufferTargets,
  depthFormatHasStencil,
} from '../standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import { VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES } from './barycentric-derivatives-wgsl.js';
import {
  VISIBILITY_SHADE_BINDING_BIN_META,
  VISIBILITY_SHADE_BINDING_DRAW_ROWS,
  VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
  VISIBILITY_SHADE_BINDING_INDEX_WORDS,
  VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM,
  VISIBILITY_SHADE_BINDING_MESH_SLICES,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
  VISIBILITY_SHADE_BINDING_OUT_HDR,
  VISIBILITY_SHADE_BINDING_SCENE_OBJECTS,
  VISIBILITY_SHADE_BINDING_SHADE_UNIFORM,
  VISIBILITY_SHADE_BINDING_VERTEX_WORDS,
  VISIBILITY_SHADE_BINDING_VIEW_UNIFORM,
  VISIBILITY_SHADE_BINDING_WORK_ITEMS,
} from './compact-shade-shader.js';
import type { PreparedVisibilityViewPlan } from './vb-controller.js';
import type { PreparedVisibilityRasterDraw, PreparedVisibilityShadeCommand } from './vb-types.js';

interface PreparedRasterPassBindings {
  sharedPrimitiveGroup0: BindingSetId | undefined;
  indirectPrimitiveGroup0ByDraw: Map<number, BindingSetId>;
  manualGroup0ByKey: Map<string, BindingSetId>;
}

interface ImportedVisibilityWorkBuffers {
  readonly counts: KernelGraphBufferHandle;
  readonly cursors: KernelGraphBufferHandle;
  readonly state: KernelGraphBufferHandle;
  readonly binMeta: KernelGraphBufferHandle;
  readonly indirectArgs: KernelGraphBufferHandle;
  readonly workItems: KernelGraphBufferHandle;
  readonly drawRows: KernelGraphBufferHandle;
}

const isVisibilityPassActive = (frame: KernelStandardPipelineFrame): boolean =>
  !frame.compositeOnly && frame.visibilityBufferPlan?.active === true;

const BASE_ROW_UBO_WORDS = new Uint32Array(4);
const BASE_ROW_UBO_BYTES = new Uint8Array(BASE_ROW_UBO_WORDS.buffer);

function writeBaseDrawRowUniform(
  res: KernelGraphFrameResources,
  baseDrawRow: number,
  firstIndex = 0,
) {
  BASE_ROW_UBO_WORDS[0] = baseDrawRow >>> 0;
  BASE_ROW_UBO_WORDS[1] = firstIndex >>> 0;
  return res.writeUniform(BASE_ROW_UBO_BYTES);
}

function manualDrawBindingKey(d: PreparedVisibilityRasterDraw): string {
  const ibKey = d.rawIndexBufferId !== undefined ? `raw:${d.rawIndexBufferId}` : `mesh:${d.meshId}`;
  const baseRow = d.indirectBuffer !== undefined ? d.drawRowIndex : 0;
  const firstIdx = d.indirectBuffer !== undefined ? d.firstIndex : 0;
  return `${d.meshId}:${ibKey}:${baseRow}:${firstIdx}`;
}

function prepareVisibilityRasterBindings(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  plan: PreparedVisibilityViewPlan,
  state: PreparedRasterPassBindings,
): void {
  state.sharedPrimitiveGroup0 = undefined;
  state.indirectPrimitiveGroup0ByDraw.clear();
  state.manualGroup0ByKey.clear();
  if (plan.rasterDraws.length === 0) return;

  const zeroRowSlice = writeBaseDrawRowUniform(res, 0);
  if (plan.rasterMode === 'primitive-index') {
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
    b.bindBuffer(1, plan.buffers.drawRowsBuffer);
    b.bindSceneObjects(2);
    b.bindUniformSlice(3, zeroRowSlice.offset, zeroRowSlice.length);
    state.sharedPrimitiveGroup0 = b.finish();

    for (let i = 0; i < plan.rasterDraws.length; i++) {
      const d = plan.rasterDraws[i];
      if (d?.indirectBuffer === undefined) continue;
      const rowSlice = writeBaseDrawRowUniform(res, d.drawRowIndex);
      const ib = res.beginBindingSet();
      ib.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
      ib.bindBuffer(1, plan.buffers.drawRowsBuffer);
      ib.bindSceneObjects(2);
      ib.bindUniformSlice(3, rowSlice.offset, rowSlice.length);
      state.indirectPrimitiveGroup0ByDraw.set(d.drawRowIndex, ib.finish());
    }
    return;
  }

  for (let i = 0; i < plan.rasterDraws.length; i++) {
    const d = plan.rasterDraws[i];
    if (d === undefined) continue;
    const key = manualDrawBindingKey(d);
    if (state.manualGroup0ByKey.has(key)) continue;
    const rowSlice =
      d.indirectBuffer !== undefined
        ? writeBaseDrawRowUniform(res, d.drawRowIndex, d.firstIndex)
        : zeroRowSlice;
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
    b.bindBuffer(1, plan.buffers.drawRowsBuffer);
    b.bindBuffer(2, plan.buffers.meshSlicesBuffer);
    b.bindSceneObjects(3);
    b.bindMeshVertexBuffer(4, d.meshId);
    if (d.rawIndexBufferId !== undefined) {
      b.bindBuffer(5, d.rawIndexBufferId);
    } else {
      b.bindMeshIndexBuffer(5, d.meshId);
    }
    b.bindUniformSlice(6, rowSlice.offset, rowSlice.length);
    state.manualGroup0ByKey.set(key, b.finish());
  }
}

function encodePrimitiveIndexVisibilityDraws(
  pass: KernelGraphRasterEncoder,
  plan: PreparedVisibilityViewPlan,
  state: PreparedRasterPassBindings,
): void {
  const sharedGroup0 = state.sharedPrimitiveGroup0;
  if (sharedGroup0 === undefined) return;
  let curShaderId: ShaderProgramId | 0 = 0;
  let curBg: BindingSetId | 0 = 0;
  let curState = -1;
  let curVbMesh: MeshId | -1 = -1;
  let curIbKey = '';

  for (let i = 0; i < plan.rasterDraws.length; i++) {
    const d = plan.rasterDraws[i];
    if (d === undefined) continue;
    const shaderId = plan.resolvePrimitiveRasterShader(d.vertexStrideBytes);
    if (shaderId === 0) continue;
    const targetBg =
      d.indirectBuffer !== undefined
        ? (state.indirectPrimitiveGroup0ByDraw.get(d.drawRowIndex) ?? sharedGroup0)
        : sharedGroup0;

    if (shaderId !== curShaderId || d.renderStateBits !== curState) {
      curShaderId = shaderId;
      curState = d.renderStateBits;
      pass.setShaderPipeline(shaderId, d.renderStateBits, 2, 0);
      curBg = 0;
    }
    if (targetBg !== curBg) {
      curBg = targetBg;
      pass.setBindGroup(0, targetBg);
    }
    if (d.meshId !== curVbMesh) {
      curVbMesh = d.meshId;
      pass.setVertexBuffer(0, d.meshId, 0);
    }
    if (d.indexKind !== 0) {
      const nextIbKey =
        d.rawIndexBufferId !== undefined
          ? `raw:${d.rawIndexBufferId}`
          : `mesh:${d.meshId}:${d.isUint32Index ? 1 : 0}`;
      if (nextIbKey !== curIbKey) {
        curIbKey = nextIbKey;
        if (d.rawIndexBufferId !== undefined) {
          pass.setIndexBuffer(d.rawIndexBufferId, true, 0, true);
        } else {
          pass.setIndexBuffer(d.meshId, d.isUint32Index, 0, false);
        }
      }
      if (d.indirectBuffer !== undefined) {
        pass.drawIndexedIndirect(d.indirectBuffer, d.indirectByteOffset ?? 0);
      } else {
        pass.drawIndexed(d.indexCount, 1, d.firstIndex, d.baseVertex, d.drawRowIndex);
      }
    } else {
      pass.draw(d.vertexCount, 1, d.firstVertex, d.drawRowIndex);
    }
  }
}

function encodeManualIndexVisibilityDraws(
  pass: KernelGraphRasterEncoder,
  plan: PreparedVisibilityViewPlan,
  group0ByKey: ReadonlyMap<string, BindingSetId>,
): void {
  const shaderId = plan.manualRasterShaderId;
  if (shaderId === 0) return;

  let curState = -1;
  let curKey = '';

  for (let i = 0; i < plan.rasterDraws.length; i++) {
    const d = plan.rasterDraws[i];
    if (d === undefined) continue;
    if (d.renderStateBits !== curState) {
      curState = d.renderStateBits;
      pass.setShaderPipeline(shaderId, d.renderStateBits, 2, 0);
      curKey = '';
    }
    const key = manualDrawBindingKey(d);
    if (key !== curKey) {
      const bg = group0ByKey.get(key);
      if (bg === undefined) continue;
      curKey = key;
      pass.setBindGroup(0, bg);
    }
    if (d.indirectBuffer !== undefined) {
      pass.drawIndirect(d.indirectBuffer, d.indirectByteOffset ?? 0);
      continue;
    }
    const cornerCount = d.indexKind !== 0 ? d.indexCount : d.vertexCount;
    const triCount = Math.floor(cornerCount / 3);
    if (triCount <= 0) continue;
    pass.draw(triCount * 3, 1, 0, d.drawRowIndex);
  }
}

function bindSurfaceShadeResources(
  b: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  frame: KernelStandardPipelineFrame,
  plan: PreparedVisibilityViewPlan,
  cmd: PreparedVisibilityShadeCommand,
): void {
  b.bindUniformSlice(
    VISIBILITY_SHADE_BINDING_VIEW_UNIFORM,
    frame.viewUniformOffset,
    frame.viewUniformLength,
  );
  b.bindMaterialSlot(VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM, cmd.materialId, 0);
  b.bindBuffer(VISIBILITY_SHADE_BINDING_MESH_SLICES, plan.buffers.meshSlicesBuffer);
  b.bindSceneObjects(VISIBILITY_SHADE_BINDING_SCENE_OBJECTS);
  b.bindMeshVertexBuffer(VISIBILITY_SHADE_BINDING_VERTEX_WORDS, cmd.meshId);
  if (cmd.includeIndexBuffer) {
    if (cmd.rawIndexBufferId !== undefined) {
      b.bindBuffer(VISIBILITY_SHADE_BINDING_INDEX_WORDS, cmd.rawIndexBufferId);
    } else {
      b.bindMeshIndexBuffer(VISIBILITY_SHADE_BINDING_INDEX_WORDS, cmd.meshId);
    }
  }
  for (let i = 0; i < cmd.materialBindings.length; i++) {
    const mb = cmd.materialBindings[i];
    if (mb?.sourceGroup1Binding !== undefined) {
      b.bindMaterialSlot(mb.binding, cmd.materialId, mb.sourceGroup1Binding);
    }
  }
}

function buildShadeCommandBindingSet(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  plan: PreparedVisibilityViewPlan,
  cmd: PreparedVisibilityShadeCommand,
  visibilityHit: KernelGraphTextureHandle,
  hdrColor: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  gbufContext: KernelGraphTextureHandle,
): BindingSetId {
  const shadeUboSlice = res.writeUniform(cmd.shadeUniformBytes);
  const b = res.beginBindingSet();
  b.bindUniformSlice(
    VISIBILITY_SHADE_BINDING_SHADE_UNIFORM,
    shadeUboSlice.offset,
    shadeUboSlice.length,
  );
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_HIT_TEXTURE, visibilityHit);
  b.bindBuffer(VISIBILITY_SHADE_BINDING_BIN_META, plan.buffers.binMetaBuffer);
  b.bindBuffer(VISIBILITY_SHADE_BINDING_WORK_ITEMS, plan.buffers.workBuffer);
  b.bindBuffer(VISIBILITY_SHADE_BINDING_DRAW_ROWS, plan.buffers.drawRowsBuffer);
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_OUT_HDR, hdrColor);
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A, dgbuf.normalPacked);
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B, dgbuf.specular);
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C, dgbuf.albedo);
  res.bindTexture(b, VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D, gbufContext);
  if (plan.shadeMode === 'surface') {
    bindSurfaceShadeResources(b, frame, plan, cmd);
  }
  return b.finish();
}

function importVisibilityWorkBuffers(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<ImportedVisibilityWorkBuffers, KernelError> {
  const zero = 0 as BufferId;
  const counts = builder.importBuffer(
    'visibility-bin-counts',
    (f) => f.visibilityBufferPlan?.buffers.countBuffer ?? zero,
  );
  if (!counts.ok) return counts;
  const cursors = builder.importBuffer(
    'visibility-bin-cursors',
    (f) => f.visibilityBufferPlan?.buffers.cursorBuffer ?? zero,
  );
  if (!cursors.ok) return cursors;
  const state = builder.importBuffer(
    'visibility-bin-state',
    (f) => f.visibilityBufferPlan?.buffers.stateBuffer ?? zero,
  );
  if (!state.ok) return state;
  const binMeta = builder.importBuffer(
    'visibility-bin-meta',
    (f) => f.visibilityBufferPlan?.buffers.binMetaBuffer ?? zero,
  );
  if (!binMeta.ok) return binMeta;
  const indirectArgs = builder.importBuffer(
    'visibility-indirect-args',
    (f) => f.visibilityBufferPlan?.buffers.indirectArgsBuffer ?? zero,
  );
  if (!indirectArgs.ok) return indirectArgs;
  const workItems = builder.importBuffer(
    'visibility-work-items',
    (f) => f.visibilityBufferPlan?.buffers.workBuffer ?? zero,
  );
  if (!workItems.ok) return workItems;
  const drawRows = builder.importBuffer(
    'visibility-draw-rows',
    (f) => f.visibilityBufferPlan?.buffers.drawRowsBuffer ?? zero,
  );
  if (!drawRows.ok) return drawRows;
  return ok({
    counts: counts.value,
    cursors: cursors.value,
    state: state.value,
    binMeta: binMeta.value,
    indirectArgs: indirectArgs.value,
    workItems: workItems.value,
    drawRows: drawRows.value,
  });
}

function addVisibilityInitAndRasterPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  gbufContext: KernelGraphTextureHandle,
  visibilityHit: KernelGraphTextureHandle,
  visibilityMask: KernelGraphTextureHandle,
  preservePreOpaqueSky: boolean,
): Result<void, KernelError> {
  const hasSkybox =
    topology.hasSkybox || topology.hasBackgroundTexture === true || preservePreOpaqueSky;
  const initAttachments: readonly KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [
    {
      target: hdrColor,
      loadOp: hasSkybox ? 'load' : 'clear',
      storeOp: 'store',
      clearColor: (frame) => frame.clearColor,
    },
    { target: dgbuf.normalPacked, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    { target: dgbuf.specular, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    { target: dgbuf.albedo, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    { target: gbufContext, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
  ];

  const initRes = builder.addRasterPass('visibility-init', {
    when: isVisibilityPassActive,
    colorAttachments: initAttachments,
    encode() {},
  });
  if (!initRes.ok) return initRes;

  const rasterState: PreparedRasterPassBindings = {
    sharedPrimitiveGroup0: undefined,
    indirectPrimitiveGroup0ByDraw: new Map(),
    manualGroup0ByKey: new Map(),
  };
  const depthHasStencil = topology.hasStencil === true || depthFormatHasStencil(mainDepth.format);
  return builder.addRasterPass('visibility-raster', {
    when: isVisibilityPassActive,
    colorAttachments: [
      { target: visibilityHit, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: visibilityMask, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: mainDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? { stencilLoadOp: 'clear' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    prepare(frame, res) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active === true) prepareVisibilityRasterBindings(frame, res, plan, rasterState);
    },
    encode(pass, frame) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.rasterDraws.length === 0) return;
      applyPassViewportScissor(pass, frame);
      if (plan.rasterMode === 'primitive-index') {
        encodePrimitiveIndexVisibilityDraws(pass, plan, rasterState);
      } else {
        encodeManualIndexVisibilityDraws(pass, plan, rasterState.manualGroup0ByKey);
      }
    },
  });
}

function addVisibilityHitMaskDebugReadbacks(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  visibilityHit: KernelGraphTextureHandle,
  visibilityMask: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const hitRb = builder.addReadbackPass('visibility-hit-readback', {
    when: (frame) =>
      isVisibilityPassActive(frame) && frame.visibilityHitReadbackTicketId !== undefined,
    source: visibilityHit,
    ticketId: (frame) => frame.visibilityHitReadbackTicketId ?? 0,
  });
  if (!hitRb.ok) return hitRb;

  return builder.addReadbackPass('visibility-mask-readback', {
    when: (frame) =>
      isVisibilityPassActive(frame) && frame.visibilityMaskReadbackTicketId !== undefined,
    source: visibilityMask,
    ticketId: (frame) => frame.visibilityMaskReadbackTicketId ?? 0,
  });
}

function addVisibilityBinningPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  visibilityMask: KernelGraphTextureHandle,
  workBufs: ImportedVisibilityWorkBuffers,
): Result<void, KernelError> {
  let clearBgId: BindingSetId | undefined;
  let countBgId: BindingSetId | undefined;
  const countRes = builder.addComputePass('material-bin-count', {
    when: isVisibilityPassActive,
    textureReads: [visibilityMask],
    bufferWrites: [
      workBufs.counts,
      workBufs.cursors,
      workBufs.state,
      workBufs.binMeta,
      workBufs.indirectArgs,
    ],
    prepare(frame, res) {
      clearBgId = undefined;
      countBgId = undefined;
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true) return;
      const clearBg = res.beginBindingSet();
      clearBg.bindBuffer(0, plan.binningUniformBuffer);
      clearBg.bindBuffer(1, plan.buffers.countBuffer);
      clearBg.bindBuffer(2, plan.buffers.cursorBuffer);
      clearBg.bindBuffer(3, plan.buffers.stateBuffer);
      clearBg.bindBuffer(4, plan.buffers.binMetaBuffer);
      clearBg.bindBuffer(5, plan.buffers.indirectArgsBuffer);
      clearBgId = clearBg.finish();
      if (plan.buffers.binCount === 0) return;
      const countBg = res.beginBindingSet();
      countBg.bindBuffer(0, plan.binningUniformBuffer);
      res.bindTexture(countBg, 1, visibilityMask);
      countBg.bindBuffer(2, plan.buffers.countBuffer);
      countBg.bindBuffer(3, plan.buffers.stateBuffer);
      countBgId = countBg.finish();
    },
    encode(pass: KernelGraphComputeEncoder, frame) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || clearBgId === undefined) return;
      const clearGroups = Math.max(1, Math.ceil(Math.max(1, plan.buffers.binCount) / 64));
      pass.dispatch(plan.clearShaderId, clearBgId, 0, 0, clearGroups, 1, 1);
      if (plan.buffers.binCount === 0 || countBgId === undefined) return;
      pass.dispatch(
        plan.countShaderId,
        countBgId,
        0,
        0,
        Math.ceil(plan.viewWidth / 8),
        Math.ceil(plan.viewHeight / 8),
        1,
      );
    },
  });
  if (!countRes.ok) return countRes;

  let reserveBgId: BindingSetId | undefined;
  const reserveRes = builder.addComputePass('material-bin-reserve', {
    when: isVisibilityPassActive,
    bufferReads: [workBufs.counts],
    bufferWrites: [workBufs.state, workBufs.binMeta, workBufs.indirectArgs],
    prepare(frame, res) {
      reserveBgId = undefined;
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.buffers.binCount === 0) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.binningUniformBuffer);
      b.bindBuffer(1, plan.buffers.countBuffer);
      b.bindBuffer(2, plan.buffers.stateBuffer);
      b.bindBuffer(3, plan.buffers.binMetaBuffer);
      b.bindBuffer(4, plan.buffers.indirectArgsBuffer);
      reserveBgId = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.buffers.binCount === 0 || reserveBgId === undefined) return;
      pass.dispatch(
        plan.reserveShaderId,
        reserveBgId,
        0,
        0,
        Math.max(1, Math.ceil(plan.buffers.binCount / 64)),
        1,
        1,
      );
    },
  });
  if (!reserveRes.ok) return reserveRes;

  let scatterBgId: BindingSetId | undefined;
  return builder.addComputePass('material-bin-scatter', {
    when: isVisibilityPassActive,
    textureReads: [visibilityMask],
    bufferReads: [workBufs.binMeta],
    bufferWrites: [workBufs.cursors, workBufs.state, workBufs.workItems],
    prepare(frame, res) {
      scatterBgId = undefined;
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.buffers.binCount === 0) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, plan.binningUniformBuffer);
      res.bindTexture(b, 1, visibilityMask);
      b.bindBuffer(2, plan.buffers.binMetaBuffer);
      b.bindBuffer(3, plan.buffers.cursorBuffer);
      b.bindBuffer(4, plan.buffers.stateBuffer);
      b.bindBuffer(5, plan.buffers.workBuffer);
      scatterBgId = b.finish();
    },
    encode(pass, frame) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.buffers.binCount === 0 || scatterBgId === undefined) return;
      pass.dispatch(
        plan.scatterShaderId,
        scatterBgId,
        0,
        0,
        Math.ceil(plan.viewWidth / 8),
        Math.ceil(plan.viewHeight / 8),
        1,
      );
    },
  });
}

function addVisibilityShadeAndGbufferReadbacks(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  visibilityHit: KernelGraphTextureHandle,
  hdrColor: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  gbufContext: KernelGraphTextureHandle,
  workBufs: ImportedVisibilityWorkBuffers,
): Result<void, KernelError> {
  const shadeBgIds: BindingSetId[] = [];
  const shadeRes = builder.addComputePass('shade-compact-gbuffer', {
    when: isVisibilityPassActive,
    textureReads: [visibilityHit],
    textureWrites: [hdrColor, dgbuf.normalPacked, dgbuf.specular, dgbuf.albedo, gbufContext],
    bufferReads: [workBufs.binMeta, workBufs.workItems, workBufs.indirectArgs],
    prepare(frame, res) {
      shadeBgIds.length = 0;
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.shadeCommands.length === 0) return;
      for (let i = 0; i < plan.shadeCommands.length; i++) {
        const cmd = plan.shadeCommands[i];
        if (cmd === undefined) continue;
        shadeBgIds[i] = buildShadeCommandBindingSet(
          frame,
          res,
          plan,
          cmd,
          visibilityHit,
          hdrColor,
          dgbuf,
          gbufContext,
        );
      }
    },
    encode(pass, frame) {
      const plan = frame.visibilityBufferPlan;
      if (plan?.active !== true || plan.shadeCommands.length === 0) return;
      for (let i = 0; i < plan.shadeCommands.length; i++) {
        const cmd = plan.shadeCommands[i];
        const bg = shadeBgIds[i];
        if (cmd === undefined || bg === undefined) continue;
        pass.dispatchIndirect(
          cmd.shaderId,
          bg,
          plan.buffers.indirectArgsBuffer,
          cmd.binIndex * VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES,
        );
      }
    },
  });
  if (!shadeRes.ok) return shadeRes;

  if (topology.visibilityDebugReadbacks !== true) return ok(undefined);
  const targets: readonly [string, KernelGraphTextureHandle, 0 | 1 | 2 | 3][] = [
    ['visibility-gbuffer-a-readback', dgbuf.normalPacked, 0],
    ['visibility-gbuffer-b-readback', dgbuf.specular, 1],
    ['visibility-gbuffer-c-readback', dgbuf.albedo, 2],
    ['visibility-gbuffer-d-readback', gbufContext, 3],
  ];
  for (const [passName, src, slot] of targets) {
    const rb = builder.addReadbackPass(passName, {
      when: (frame) =>
        isVisibilityPassActive(frame) &&
        frame.visibilityGbufferReadbackTickets?.[slot] !== undefined,
      source: src,
      ticketId: (frame) => frame.visibilityGbufferReadbackTickets?.[slot] ?? 0,
    });
    if (!rb.ok) return rb;
  }
  return ok(undefined);
}

export function addVisibilityBufferGBufferPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  preservePreOpaqueSky: boolean,
  targets?: {
    setExtra?(name: string, handle: KernelGraphTextureHandle): void;
    setExtraBuffer?(name: string, handle: KernelGraphBufferHandle): void;
  },
): Result<void, KernelError> {
  const gbufContext = dgbuf.context;
  if (gbufContext === undefined) return ok(undefined);

  const scaleDesc =
    topology.renderScale !== undefined && topology.renderScale < 0.999
      ? { size: 'surface-scaled' as const, scale: topology.renderScale }
      : { size: 'surface' as const };
  const hitRes = builder.createTexture('visibility-hit', { format: 'rg32uint', ...scaleDesc });
  if (!hitRes.ok) return hitRes;
  const maskRes = builder.createTexture('visibility-mask', { format: 'r32uint', ...scaleDesc });
  if (!maskRes.ok) return maskRes;

  const workBufsRes = importVisibilityWorkBuffers(builder);
  if (!workBufsRes.ok) return workBufsRes;
  targets?.setExtra?.('visibility-hit', hitRes.value);
  targets?.setExtra?.('visibility-mask', maskRes.value);
  targets?.setExtraBuffer?.('visibility-draw-rows', workBufsRes.value.drawRows);
  targets?.setExtraBuffer?.('visibility-bin-meta', workBufsRes.value.binMeta);

  const initRasterRes = addVisibilityInitAndRasterPasses(
    builder,
    topology,
    hdrColor,
    mainDepth,
    dgbuf,
    gbufContext,
    hitRes.value,
    maskRes.value,
    preservePreOpaqueSky,
  );
  if (!initRasterRes.ok) return initRasterRes;

  if (topology.visibilityDebugReadbacks === true) {
    const rbRes = addVisibilityHitMaskDebugReadbacks(builder, hitRes.value, maskRes.value);
    if (!rbRes.ok) return rbRes;
  }

  const binRes = addVisibilityBinningPasses(builder, maskRes.value, workBufsRes.value);
  if (!binRes.ok) return binRes;

  return addVisibilityShadeAndGbufferReadbacks(
    builder,
    topology,
    hitRes.value,
    hdrColor,
    dgbuf,
    gbufContext,
    workBufsRes.value,
  );
}
