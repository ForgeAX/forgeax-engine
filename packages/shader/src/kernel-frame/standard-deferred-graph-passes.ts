// Deferred GBuffer, Deferred Lighting, Deferred Forward-Only Opaque, and SceneData graph passes.

import {
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod/cluster-lod-draw-encode.js';
import type {
  KernelGraphClearColor,
  KernelGraphColorAttachment,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import {
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_OCCLUSION_CANDIDATES,
  DRAW_FLAG_OCCLUSION_INDIRECT,
  DRAW_FLAG_SEEDED_DEPTH,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId, TextureOrTempId } from './kernel-primitives.js';
import {
  type KernelError,
  ok,
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_GBUFFER,
  RENDER_STATE_SEEDED_EQUAL,
  type Result,
} from './kernel-primitives.js';
import { resolveDeferredGbufferPassShader } from './pass-shader-resolution.js';
import {
  applyPassViewportScissor,
  type DeferredGBufferTargets,
  depthFormatHasStencil,
  forEachUnexcludedQueueRange,
  prepareScene4BglBindings,
  UNFOGGED_RIGID_CUSTOM_QUEUE,
  UNFOGGED_RIGID_MASKED_QUEUE,
  UNFOGGED_RIGID_OPAQUE_QUEUE,
  UNFOGGED_SKINNED_CUSTOM_QUEUE,
  UNFOGGED_SKINNED_MASKED_QUEUE,
  UNFOGGED_SKINNED_OPAQUE_QUEUE,
} from './standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from './types.js';

interface DeferredGbufferVariant {
  readonly compact: boolean;
  readonly withVisibleSurface: boolean;
  readonly withTemporal: boolean;
  readonly useCompactChannels: boolean;
  readonly useCompactTargets: boolean;
  readonly hasSubsurfaceContext: boolean;
}

function resolveDeferredGbufferAttachId(v: DeferredGbufferVariant): number {
  if (v.withVisibleSurface) return v.hasSubsurfaceContext ? 12 : 10;
  if (v.useCompactChannels && v.withTemporal) return 17;
  if (v.useCompactTargets && v.withTemporal) return 16;
  if (v.withTemporal) return v.hasSubsurfaceContext ? 13 : 6;
  if (v.useCompactChannels) return 15;
  if (v.useCompactTargets) return 9;
  return v.hasSubsurfaceContext ? 14 : 5;
}

function selectDeferredCompactRigidShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  if (v.withTemporal) {
    if (v.useCompactChannels) {
      return textured
        ? (shaders.deferredGbufferCompactChannelsTemporal ??
            shaders.deferredGbufferCompactTemporal ??
            shaders.deferredGbufferCompact)
        : (shaders.deferredGbufferCompactChannelsTemporalUntextured ??
            shaders.deferredGbufferCompactTemporalUntextured ??
            shaders.deferredGbufferCompactUntextured);
    }
    return textured
      ? (shaders.deferredGbufferCompactTemporal ?? shaders.deferredGbufferCompact)
      : (shaders.deferredGbufferCompactTemporalUntextured ??
          shaders.deferredGbufferCompactUntextured);
  }
  if (v.useCompactChannels) {
    return textured
      ? (shaders.deferredGbufferCompactChannels ?? shaders.deferredGbufferCompact)
      : (shaders.deferredGbufferCompactChannelsUntextured ??
          shaders.deferredGbufferCompactUntextured);
  }
  return textured ? shaders.deferredGbufferCompact : shaders.deferredGbufferCompactUntextured;
}

function selectDeferredStandardRigidShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  if (v.withVisibleSurface) {
    return textured
      ? (shaders.deferredGbufferVisibleSurface ?? shaders.deferredGbufferTemporal)
      : (shaders.deferredGbufferVisibleSurfaceUntextured ??
          shaders.deferredGbufferTemporalUntextured);
  }
  if (v.withTemporal) {
    if (v.hasSubsurfaceContext) {
      return textured
        ? (shaders.deferredGbufferTemporalSss ?? shaders.deferredGbufferTemporal)
        : (shaders.deferredGbufferTemporalSssUntextured ??
            shaders.deferredGbufferTemporalUntextured);
    }
    return textured ? shaders.deferredGbufferTemporal : shaders.deferredGbufferTemporalUntextured;
  }
  if (v.hasSubsurfaceContext) {
    return textured
      ? (shaders.deferredGbufferSss ?? shaders.deferredGbuffer)
      : (shaders.deferredGbufferSssUntextured ?? shaders.deferredGbufferUntextured);
  }
  return textured ? shaders.deferredGbuffer : shaders.deferredGbufferUntextured;
}

function selectDeferredRigidShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  return v.compact
    ? selectDeferredCompactRigidShader(shaders, v, textured)
    : selectDeferredStandardRigidShader(shaders, v, textured);
}

function selectDeferredCompactSkinnedShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  if (v.withTemporal) {
    if (v.useCompactChannels) {
      return textured
        ? (shaders.deferredGbufferCompactChannelsTemporalSkinned ??
            shaders.deferredGbufferCompactTemporalSkinned ??
            shaders.deferredGbufferCompactSkinned)
        : (shaders.deferredGbufferCompactChannelsTemporalUntexturedSkinned ??
            shaders.deferredGbufferCompactTemporalUntexturedSkinned ??
            shaders.deferredGbufferCompactUntexturedSkinned);
    }
    return textured
      ? (shaders.deferredGbufferCompactTemporalSkinned ?? shaders.deferredGbufferCompactSkinned)
      : (shaders.deferredGbufferCompactTemporalUntexturedSkinned ??
          shaders.deferredGbufferCompactUntexturedSkinned);
  }
  if (v.useCompactChannels) {
    return textured
      ? (shaders.deferredGbufferCompactChannelsSkinned ?? shaders.deferredGbufferCompactSkinned)
      : (shaders.deferredGbufferCompactChannelsUntexturedSkinned ??
          shaders.deferredGbufferCompactUntexturedSkinned);
  }
  return textured
    ? shaders.deferredGbufferCompactSkinned
    : shaders.deferredGbufferCompactUntexturedSkinned;
}

function selectDeferredStandardSkinnedShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  if (v.withVisibleSurface) {
    return textured
      ? (shaders.deferredGbufferVisibleSurfaceSkinned ?? shaders.deferredGbufferTemporalSkinned)
      : (shaders.deferredGbufferVisibleSurfaceUntexturedSkinned ??
          shaders.deferredGbufferTemporalUntexturedSkinned);
  }
  if (v.withTemporal) {
    if (v.hasSubsurfaceContext) {
      return textured
        ? (shaders.deferredGbufferTemporalSssSkinned ?? shaders.deferredGbufferTemporalSkinned)
        : (shaders.deferredGbufferTemporalSssUntexturedSkinned ??
            shaders.deferredGbufferTemporalUntexturedSkinned);
    }
    return textured
      ? shaders.deferredGbufferTemporalSkinned
      : shaders.deferredGbufferTemporalUntexturedSkinned;
  }
  if (v.hasSubsurfaceContext) {
    return textured
      ? (shaders.deferredGbufferSssSkinned ?? shaders.deferredGbufferSkinned)
      : (shaders.deferredGbufferSssUntexturedSkinned ?? shaders.deferredGbufferUntexturedSkinned);
  }
  return textured ? shaders.deferredGbufferSkinned : shaders.deferredGbufferUntexturedSkinned;
}

function selectDeferredSkinnedShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  v: DeferredGbufferVariant,
  textured: boolean,
): ShaderProgramId {
  return v.compact
    ? selectDeferredCompactSkinnedShader(shaders, v, textured)
    : selectDeferredStandardSkinnedShader(shaders, v, textured);
}

function buildDeferredGBufferColorAttachments(
  hdrColor: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  hdrLoadOp: GPULoadOp,
  gbufLoadOp: GPULoadOp,
  hdrClearColor: KernelGraphClearColor<KernelStandardPipelineFrame>,
): readonly KernelGraphColorAttachment<KernelStandardPipelineFrame>[] {
  const attachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [
    {
      target: hdrColor,
      loadOp: hdrLoadOp,
      storeOp: 'store',
      clearColor: hdrClearColor,
    },
    {
      target: dgbuf.normalPacked,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearColor: [0, 0, 0, 0],
    },
    { target: dgbuf.specular, loadOp: gbufLoadOp, storeOp: 'store', clearColor: [0, 0, 0, 0] },
    { target: dgbuf.albedo, loadOp: gbufLoadOp, storeOp: 'store', clearColor: [0, 0, 0, 0] },
  ];
  if (dgbuf.context !== undefined) {
    attachments.push({
      target: dgbuf.context,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearColor: [0, 0, 0, 0],
    });
  }
  if (dgbuf.receiver !== undefined) {
    attachments.push({
      target: dgbuf.receiver,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearColor: [0, 0, 0, 0],
    });
  }
  if (dgbuf.visibleSurface !== undefined) {
    attachments.push({
      target: dgbuf.visibleSurface,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearColor: [0, 0, 0, 0],
    });
  }
  if (dgbuf.temporal !== undefined) {
    attachments.push({
      target: dgbuf.temporal,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearColor: [0, 0, -1, 1],
    });
  }
  return attachments;
}

type OpaqueQueue = { readonly queue: number; readonly skinned?: boolean | undefined };

// A queue can own several auxiliary shaders. A Deferred writer wins, otherwise
// the same queue excluded from the base GBuffer must be shaded exactly once.
// Reuse scratch within the graph pass, including when material tables change.
function createDeferredQueuePartition() {
  const excluded: OpaqueQueue[] = [];
  const forwardOnly: OpaqueQueue[] = [];
  const seen = new Set<number>();
  const partition = { excluded, forwardOnly };
  function addForward(entry: OpaqueQueue) {
    if (seen.has(entry.queue)) return;
    seen.add(entry.queue);
    excluded.push(entry);
    forwardOnly.push(entry);
  }
  return (frame: KernelStandardPipelineFrame) => {
    excluded.length = 0;
    forwardOnly.length = 0;
    seen.clear();
    for (const entry of frame.customDeferredGbufferQueues) {
      seen.add(entry.queue);
      excluded.push(entry);
    }
    if (frame.customGBufferQueues !== undefined) {
      for (const entry of frame.customGBufferQueues) addForward(entry);
    }
    if (frame.customScreenShadowQueues !== undefined) {
      for (const entry of frame.customScreenShadowQueues) addForward(entry);
    }
    for (const entry of frame.customShadowQueues) {
      if (entry.forwardOnlyInDeferred === true) addForward(entry);
    }
    return partition;
  };
}

function emitForwardOnlyCustomDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  forwardCustom: readonly OpaqueQueue[],
  mask: number,
  drawFlags: number,
): void {
  for (let i = 0; i < forwardCustom.length; i++) {
    const entry = forwardCustom[i];
    if (entry === undefined) continue;
    if (
      (entry.queue >= 2350 && entry.queue <= 2449) ||
      (entry.queue >= 2491 && entry.queue <= 2500)
    )
      continue;
    if (entry.skinned === true && frame.skinnedObjectCount <= 0) continue;
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_OPAQUE,
      sortMode: SORT_MATERIAL_PSO,
      drawFlags: entry.skinned === true ? DRAW_FLAG_INSTANCING : drawFlags,
      queueMin: entry.queue,
      queueMax: entry.queue,
      layerMask: mask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings: frame.shadowBindSet,
      passAttachmentId: 2,
    });
  }
}

/**
 * Returns `true` when any fragment-discard feature (view clip planes, material clip planes,
 * clip caps, alphaHash, alphaToCoverage, or dithered LOD cross-fade) may execute on pure opaque
 * Deferred GBuffer draws this frame.
 */
export function hasDeferredOpaqueDiscardRisk(frame: KernelStandardPipelineFrame): boolean {
  return (
    frame.hasAlphaToCoverage === true ||
    frame.hasAlphaHash === true ||
    frame.camera.clipCaps === true ||
    frame.camera.clippingPlane !== undefined ||
    frame.camera.clippingPlane1 !== undefined ||
    (frame.camera.clippingPlanes?.length ?? 0) > 0 ||
    frame.hasMaterialClipping === true ||
    frame.camera.hasLodTransition === true ||
    frame.hasLodFade === true
  );
}

function selectDeferredOpaqueShader(
  frame: KernelStandardPipelineFrame,
  v: DeferredGbufferVariant,
  skinned: boolean,
  textured: boolean,
  fallback: ShaderProgramId,
  discardRisk: boolean,
): ShaderProgramId {
  if (discardRisk) return fallback;
  if (v.withVisibleSurface) {
    const vs = skinned
      ? textured
        ? frame.shaders.deferredGbufferVisibleSurfaceSkinnedOpaque
        : frame.shaders.deferredGbufferVisibleSurfaceUntexturedSkinnedOpaque
      : textured
        ? frame.shaders.deferredGbufferVisibleSurfaceOpaque
        : frame.shaders.deferredGbufferVisibleSurfaceUntexturedOpaque;
    return vs !== undefined && vs !== 0 ? vs : fallback;
  }
  const id = frame.getDeferredGbufferOpaqueShader?.(
    v.compact,
    v.withTemporal,
    v.useCompactChannels,
    v.hasSubsurfaceContext,
    skinned,
    textured,
  );
  return id !== undefined && id !== 0 ? id : fallback;
}

function emitRigidDeferredGbufferRanges(
  emitGbufRange: (
    queueMin: number,
    queueMax: number,
    overrideShader: ShaderProgramId,
    sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
    drawFlags: number,
    seededOpaque: boolean,
  ) => void,
  frame: KernelStandardPipelineFrame,
  skipForwardOnlyQueue: boolean,
  rigidOpaqueShader: ShaderProgramId,
  rigidDiscardShader: ShaderProgramId,
  opaqueFlags: number,
  discardFlags: number,
  seededOpaque: boolean,
): void {
  if (!skipForwardOnlyQueue) {
    if (rigidOpaqueShader === rigidDiscardShader && opaqueFlags === discardFlags && !seededOpaque) {
      emitGbufRange(0, 2450, rigidDiscardShader, SORT_FRONT_TO_BACK, discardFlags, false);
      return;
    }
    if (frame.unfoggedOpaque === true) {
      emitGbufRange(
        0,
        UNFOGGED_RIGID_OPAQUE_QUEUE,
        rigidOpaqueShader,
        SORT_FRONT_TO_BACK,
        opaqueFlags,
        seededOpaque,
      );
      emitGbufRange(
        UNFOGGED_RIGID_CUSTOM_QUEUE,
        UNFOGGED_RIGID_MASKED_QUEUE,
        rigidDiscardShader,
        SORT_FRONT_TO_BACK,
        discardFlags,
        false,
      );
      emitGbufRange(
        UNFOGGED_RIGID_MASKED_QUEUE + 1,
        2345,
        rigidOpaqueShader,
        SORT_FRONT_TO_BACK,
        opaqueFlags,
        seededOpaque,
      );
    } else {
      emitGbufRange(0, 2345, rigidOpaqueShader, SORT_FRONT_TO_BACK, opaqueFlags, seededOpaque);
    }
    emitGbufRange(2346, 2348, rigidDiscardShader, SORT_FRONT_TO_BACK, discardFlags, false);
    emitGbufRange(2349, 2349, rigidOpaqueShader, SORT_FRONT_TO_BACK, opaqueFlags, seededOpaque);
    emitGbufRange(2350, 2450, rigidDiscardShader, SORT_FRONT_TO_BACK, discardFlags, false);
    return;
  }
  if (frame.unfoggedOpaque === true) {
    emitGbufRange(
      0,
      UNFOGGED_RIGID_OPAQUE_QUEUE,
      rigidOpaqueShader,
      SORT_FRONT_TO_BACK,
      opaqueFlags,
      seededOpaque,
    );
    emitGbufRange(
      UNFOGGED_RIGID_MASKED_QUEUE,
      UNFOGGED_RIGID_MASKED_QUEUE,
      rigidDiscardShader,
      SORT_FRONT_TO_BACK,
      discardFlags,
      false,
    );
    emitGbufRange(
      UNFOGGED_RIGID_MASKED_QUEUE + 1,
      2345,
      rigidOpaqueShader,
      SORT_FRONT_TO_BACK,
      opaqueFlags,
      seededOpaque,
    );
  } else {
    emitGbufRange(0, 2345, rigidOpaqueShader, SORT_FRONT_TO_BACK, opaqueFlags, seededOpaque);
  }
  emitGbufRange(2349, 2349, rigidOpaqueShader, SORT_FRONT_TO_BACK, opaqueFlags, seededOpaque);
  emitGbufRange(2450, 2450, rigidDiscardShader, SORT_FRONT_TO_BACK, discardFlags, false);
}

function selectCustomDeferredQueueShader(
  frame: KernelStandardPipelineFrame,
  entry: KernelStandardPipelineFrame['customDeferredGbufferQueues'][number],
  variant: DeferredGbufferVariant,
): ShaderProgramId | undefined {
  return resolveDeferredGbufferPassShader(frame, entry, variant).shaderId;
}

function emitSkinnedDeferredGbufferRanges(
  emitGbufRange: (
    queueMin: number,
    queueMax: number,
    overrideShader: ShaderProgramId,
    sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
    drawFlags: number,
    seededOpaque: boolean,
  ) => void,
  frame: KernelStandardPipelineFrame,
  skipForwardOnlyQueue: boolean,
  skinnedOpaqueShader: ShaderProgramId,
  skinnedDiscardShader: ShaderProgramId,
  seededOpaque: boolean,
): void {
  if (frame.skinnedObjectCount <= 0) return;
  const opaqueFlags = DRAW_FLAG_INSTANCING | (seededOpaque ? DRAW_FLAG_SEEDED_DEPTH : 0);
  if (
    !skipForwardOnlyQueue &&
    skinnedOpaqueShader === skinnedDiscardShader &&
    opaqueFlags === DRAW_FLAG_INSTANCING &&
    !seededOpaque
  ) {
    emitGbufRange(2451, 2490, skinnedDiscardShader, SORT_MATERIAL_PSO, DRAW_FLAG_INSTANCING, false);
    return;
  }
  if (frame.unfoggedOpaque === true) {
    emitGbufRange(
      2451,
      UNFOGGED_SKINNED_OPAQUE_QUEUE,
      skinnedOpaqueShader,
      SORT_MATERIAL_PSO,
      opaqueFlags,
      seededOpaque,
    );
    if (!skipForwardOnlyQueue) {
      emitGbufRange(
        UNFOGGED_SKINNED_CUSTOM_QUEUE,
        UNFOGGED_SKINNED_MASKED_QUEUE,
        skinnedDiscardShader,
        SORT_MATERIAL_PSO,
        DRAW_FLAG_INSTANCING,
        false,
      );
    } else {
      emitGbufRange(
        UNFOGGED_SKINNED_MASKED_QUEUE,
        UNFOGGED_SKINNED_MASKED_QUEUE,
        skinnedDiscardShader,
        SORT_MATERIAL_PSO,
        DRAW_FLAG_INSTANCING,
        false,
      );
    }
    emitGbufRange(
      UNFOGGED_SKINNED_MASKED_QUEUE + 1,
      2487,
      skinnedOpaqueShader,
      SORT_MATERIAL_PSO,
      opaqueFlags,
      seededOpaque,
    );
  } else {
    emitGbufRange(2451, 2487, skinnedOpaqueShader, SORT_MATERIAL_PSO, opaqueFlags, seededOpaque);
  }
  emitGbufRange(
    skipForwardOnlyQueue ? 2490 : 2488,
    2490,
    skinnedDiscardShader,
    SORT_MATERIAL_PSO,
    DRAW_FLAG_INSTANCING,
    false,
  );
}

function resolveDeferredOcclusionFlags(
  frame: KernelStandardPipelineFrame,
  twoPhase: boolean,
  occlusionEnabled: boolean,
): number {
  if (twoPhase || !occlusionEnabled || !frame.occlusionCandidates) return DRAW_FLAG_INSTANCING;
  return (
    DRAW_FLAG_INSTANCING |
    DRAW_FLAG_OCCLUSION_CANDIDATES |
    (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
  );
}

function isDeferredDepthSeededForFrame(
  frame: KernelStandardPipelineFrame,
  seededDepth: boolean,
  discardRisk: boolean,
  depthPrepassSeededProbe?: () => boolean,
): boolean {
  return (
    seededDepth &&
    frame.camera.skipTemporal !== true &&
    !discardRisk &&
    (depthPrepassSeededProbe === undefined || depthPrepassSeededProbe())
  );
}

function emitDeferredCustomAndTailQueues(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  variant: DeferredGbufferVariant,
  attachId: number,
  mask: number,
  skipForwardOnlyQueue: boolean,
  rigidDiscardShader: ShaderProgramId,
  emitGbufRange: (
    queueMin: number,
    queueMax: number,
    overrideShader: ShaderProgramId,
    sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
    drawFlags: number,
    seededOpaque: boolean,
  ) => void,
  tryIndirectGbuf: (
    queueMin: number,
    queueMax: number,
    overrideShader: ShaderProgramId,
    seeded: boolean,
  ) => boolean,
): void {
  if (!skipForwardOnlyQueue) {
    emitGbufRange(2491, 2500, rigidDiscardShader, SORT_MATERIAL_PSO, DRAW_FLAG_INSTANCING, false);
  }
  for (let q = 0; q < frame.customDeferredGbufferQueues.length; q++) {
    const entry = frame.customDeferredGbufferQueues[q];
    if (entry === undefined) continue;
    if (entry.skinned === true && frame.skinnedObjectCount <= 0) continue;
    const customShaderId = selectCustomDeferredQueueShader(frame, entry, variant);
    if (customShaderId === undefined) continue;
    if (!tryIndirectGbuf(entry.queue, entry.queue, customShaderId, false)) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_GBUFFER,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: entry.queue,
        queueMax: entry.queue,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: customShaderId,
        passAttachmentId: attachId,
      });
    }
  }
}

function createDeferredGbufferDrawEncoder(
  variant: DeferredGbufferVariant,
  attachId: number,
  skipForwardOnlyQueue: boolean,
  twoPhase: boolean,
  occlusionEnabled: boolean,
  clusterRowSliceBgs: readonly BindingSetId[],
  includeClusterLod = true,
  seededDepth = false,
  depthPrepassSeededProbe?: () => boolean,
): (pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) => void {
  const partition = skipForwardOnlyQueue ? createDeferredQueuePartition() : undefined;
  return (pass, frame) => {
    if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
    applyPassViewportScissor(pass, frame);
    const mask = frame.camera.cullMask ?? 0xffff_ffff;
    const textured = frame.hasTexturedMaterial === true;
    const discardRisk = hasDeferredOpaqueDiscardRisk(frame);
    const seededOpaqueDepth = isDeferredDepthSeededForFrame(
      frame,
      seededDepth,
      discardRisk,
      depthPrepassSeededProbe,
    );
    const rigidDiscardShader = selectDeferredRigidShader(frame.shaders, variant, textured);
    const rigidOpaqueShader = selectDeferredOpaqueShader(
      frame,
      variant,
      false,
      textured,
      rigidDiscardShader,
      discardRisk,
    );
    const discardFlags = resolveDeferredOcclusionFlags(frame, twoPhase, occlusionEnabled);
    const opaqueFlags = discardFlags | (seededOpaqueDepth ? DRAW_FLAG_SEEDED_DEPTH : 0);
    const useDirectRowIndirect =
      !twoPhase &&
      !(occlusionEnabled && frame.occlusionCandidates) &&
      frame.geometryLane !== 'direct' &&
      frame.encodeDirectRowIndirectDraws !== undefined;
    const tryIndirectGbuf = (
      queueMin: number,
      queueMax: number,
      overrideShader: ShaderProgramId,
      seeded: boolean,
    ): boolean =>
      useDirectRowIndirect &&
      frame.encodeDirectRowIndirectDraws?.(pass, {
        queueMin,
        queueMax,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        extraBindings: 0,
        overrideShader,
        passAttachmentId: attachId,
        viewProj: frame.camera.viewProj,
        ...(seeded ? { seededDepth: true } : {}),
        recordMainPassDraws: true,
      }) === true;
    const allDeferredExcluded = partition?.(frame).excluded ?? frame.customDeferredGbufferQueues;
    const emitGbufRange = (
      queueMin: number,
      queueMax: number,
      overrideShader: ShaderProgramId,
      sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
      drawFlags: number,
      seeded: boolean,
    ) => {
      forEachUnexcludedQueueRange(
        queueMin,
        queueMax,
        allDeferredExcluded,
        () => true,
        (qMin, qMax) => {
          if (!tryIndirectGbuf(qMin, qMax, overrideShader, seeded)) {
            pass.drawRenderers({
              cullId: frame.mainCullId,
              passTag: PASS_TAG_GBUFFER,
              sortMode,
              drawFlags,
              queueMin: qMin,
              queueMax: qMax,
              layerMask: mask,
              viewUniformOffset: frame.viewUniformOffset,
              viewUniformLength: frame.viewUniformLength,
              overrideShader,
              passAttachmentId: attachId,
            });
          }
        },
      );
    };
    emitRigidDeferredGbufferRanges(
      emitGbufRange,
      frame,
      skipForwardOnlyQueue,
      rigidOpaqueShader,
      rigidDiscardShader,
      opaqueFlags,
      discardFlags,
      seededOpaqueDepth,
    );
    emitDeferredCustomAndTailQueues(
      pass,
      frame,
      variant,
      attachId,
      mask,
      skipForwardOnlyQueue,
      rigidDiscardShader,
      emitGbufRange,
      tryIndirectGbuf,
    );
    if (frame.skinnedObjectCount > 0) {
      const skinnedDiscardShader = selectDeferredSkinnedShader(frame.shaders, variant, textured);
      const skinnedOpaqueShader = selectDeferredOpaqueShader(
        frame,
        variant,
        true,
        textured,
        skinnedDiscardShader,
        discardRisk,
      );
      emitSkinnedDeferredGbufferRanges(
        emitGbufRange,
        frame,
        skipForwardOnlyQueue,
        skinnedOpaqueShader,
        skinnedDiscardShader,
        seededOpaqueDepth,
      );
    }
    if (includeClusterLod && clusterRowSliceBgs.length > 0) {
      encodeDeferredClusterLodDraws(
        pass,
        frame,
        variant,
        rigidOpaqueShader,
        rigidDiscardShader,
        attachId,
        clusterRowSliceBgs,
        seededOpaqueDepth,
      );
    }
  };
}

function isPureOpaqueClusterLodDraw(
  baseQueue: number | undefined,
  renderStateBits: number,
  customShaderByQueue: ReadonlyMap<number, ShaderProgramId> | undefined,
): boolean {
  if (baseQueue !== undefined && customShaderByQueue?.has(baseQueue) === true) return false;
  if ((renderStateBits & RENDER_STATE_SEEDED_EQUAL) !== 0) return false;
  return (
    baseQueue === undefined ||
    (baseQueue <= 2345 &&
      baseQueue !== UNFOGGED_RIGID_CUSTOM_QUEUE &&
      baseQueue !== UNFOGGED_RIGID_MASKED_QUEUE) ||
    baseQueue === 2349
  );
}

function encodeDeferredClusterLodDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  variant: DeferredGbufferVariant,
  rigidOpaqueShader: ShaderProgramId,
  rigidDiscardShader: ShaderProgramId,
  attachId: number,
  clusterRowSliceBgs: readonly BindingSetId[],
  seededOpaqueDepth: boolean,
): void {
  let customShaderByQueue: Map<number, ShaderProgramId> | undefined;
  for (let q = 0; q < frame.customDeferredGbufferQueues.length; q++) {
    const entry = frame.customDeferredGbufferQueues[q];
    if (entry === undefined || entry.skinned === true) continue;
    const cId = selectCustomDeferredQueueShader(frame, entry, variant);
    if (cId !== undefined) {
      customShaderByQueue ??= new Map<number, ShaderProgramId>();
      customShaderByQueue.set(entry.queue, cId);
    }
  }
  const hasPerDrawSplit =
    customShaderByQueue !== undefined || rigidOpaqueShader !== rigidDiscardShader;
  encodeClusterLodPairedIndirectDraws(pass, frame.clusterLodMainPlan?.draws, clusterRowSliceBgs, {
    consumer: 'gbuffer',
    viewUniformOffset: frame.viewUniformOffset,
    extraBindings: 0,
    overrideShader: rigidOpaqueShader,
    ...(hasPerDrawSplit
      ? {
          resolveDrawShader: (d) =>
            (d.baseQueue !== undefined ? customShaderByQueue?.get(d.baseQueue) : undefined) ??
            (isPureOpaqueClusterLodDraw(d.baseQueue, d.renderStateBits, customShaderByQueue)
              ? rigidOpaqueShader
              : rigidDiscardShader),
        }
      : {}),
    ...(seededOpaqueDepth
      ? {
          resolveSeededDepth: (d) =>
            isPureOpaqueClusterLodDraw(d.baseQueue, d.renderStateBits, customShaderByQueue),
        }
      : {}),
    passAttachmentId: attachId,
    seededDepth: seededOpaqueDepth,
  });
}

function addDeferredTwoPhaseLatePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  depthHasStencil: boolean,
  encodeDraws: (pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) => void,
): Result<void, KernelError> {
  const hzbRes = builder.addComputePass('standard-gbuffer-hzb-cull', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [builder.view(mainDepth, { aspect: 'depth-only' })],
    encode() {
      // Real GPU early-depth HZB pyramid + late occlusion cull is encoded in WgpuKernelExecutor
      // at this compute pass boundary between standard-gbuffer (early) and standard-gbuffer-late.
    },
  });
  if (!hzbRes.ok) return hzbRes;
  return builder.addRasterPass('standard-gbuffer-late', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: buildDeferredGBufferColorAttachments(
      hdrColor,
      dgbuf,
      'load',
      'load',
      [0, 0, 0, 0],
    ),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    encode: encodeDraws,
  });
}

function buildDeferredGbufferVariant(
  dgbuf: DeferredGBufferTargets,
  compact: boolean,
): DeferredGbufferVariant {
  return {
    compact,
    withVisibleSurface:
      !compact && dgbuf.visibleSurface !== undefined && dgbuf.temporal !== undefined,
    withTemporal: dgbuf.temporal !== undefined,
    useCompactChannels: compact && dgbuf.receiver !== undefined,
    useCompactTargets: compact && dgbuf.receiver === undefined,
    hasSubsurfaceContext: dgbuf.subsurfaceDiffuse !== undefined,
  };
}

function addDeferredVisibleSurfaceReadbackIfNeeded(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  dgbuf: DeferredGBufferTargets,
  emitVisibleSurfaceReadback: boolean,
): Result<void, KernelError> {
  if (!emitVisibleSurfaceReadback || dgbuf.visibleSurface === undefined) return ok(undefined);
  return builder.addReadbackPass('visible-surface-observation', {
    when: (frame) => !frame.compositeOnly && frame.visibleSurfaceReadbackTicketId !== undefined,
    source: dgbuf.visibleSurface,
    ticketId: (frame) => frame.visibleSurfaceReadbackTicketId ?? 0,
  });
}

function buildDeferredGbufferPrimaryPassDesc(
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  hasSkybox: boolean,
  depthHasStencil: boolean,
  retest: boolean,
  hasPrepopulatedDepth: boolean,
  clusterRowSliceBgs: BindingSetId[],
  encodeEarly: (pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) => void,
) {
  const gbufLoadOp: GPULoadOp = retest ? 'load' : 'clear';
  const depthLoadOp: GPULoadOp = retest || hasPrepopulatedDepth ? 'load' : 'clear';
  return {
    when: retest
      ? (frame: KernelStandardPipelineFrame) =>
          !frame.compositeOnly && frame.occlusionIndirect?.() === true
      : (frame: KernelStandardPipelineFrame) => !frame.compositeOnly,
    colorAttachments: buildDeferredGBufferColorAttachments(
      hdrColor,
      dgbuf,
      retest || hasSkybox ? 'load' : 'clear',
      gbufLoadOp,
      (frame) => frame.clearColor,
    ),
    depthAttachment: {
      target: mainDepth,
      loadOp: depthLoadOp,
      storeOp: 'store' as const,
      clearDepth: 0.0,
      ...(depthHasStencil
        ? { stencilLoadOp: depthLoadOp, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    ...(retest
      ? {}
      : {
          prepare(frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) {
            prepareClusterLodRowSliceBindings(
              res,
              frame.clusterLodMainPlan?.draws,
              clusterRowSliceBgs,
            );
          },
        }),
    encode: retest
      ? (pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) => {
          applyPassViewportScissor(pass, frame);
          if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
          pass.drawOcclusionRetest();
        }
      : encodeEarly,
  };
}

export function addDeferredGBufferPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  hasSkybox: boolean,
  hasStencil: boolean,
  skipForwardOnlyQueue = false,
  compact = false,
  twoPhase = false,
  retest = false,
  emitVisibleSurfaceReadback = true,
  occlusionEnabled = true,
  hasPrepopulatedDepth = false,
  depthPrepassSeededProbe?: () => boolean,
): Result<void, KernelError> {
  const depthHasStencil = hasStencil || depthFormatHasStencil(mainDepth.format);
  const variant = buildDeferredGbufferVariant(dgbuf, compact);
  const attachId = resolveDeferredGbufferAttachId(variant);
  const clusterRowSliceBgs: BindingSetId[] = [];
  const encodeEarly = createDeferredGbufferDrawEncoder(
    variant,
    attachId,
    skipForwardOnlyQueue,
    twoPhase,
    occlusionEnabled,
    clusterRowSliceBgs,
    true,
    hasPrepopulatedDepth,
    depthPrepassSeededProbe,
  );
  const earlyRes = builder.addRasterPass(
    retest ? 'standard-gbuffer-retest' : 'standard-gbuffer',
    buildDeferredGbufferPrimaryPassDesc(
      hdrColor,
      mainDepth,
      dgbuf,
      hasSkybox,
      depthHasStencil,
      retest,
      hasPrepopulatedDepth,
      clusterRowSliceBgs,
      encodeEarly,
    ),
  );
  if (!earlyRes.ok) return earlyRes;
  if (twoPhase && !retest) {
    const encodeLate = createDeferredGbufferDrawEncoder(
      variant,
      attachId,
      skipForwardOnlyQueue,
      twoPhase,
      occlusionEnabled,
      clusterRowSliceBgs,
      false,
      hasPrepopulatedDepth,
      depthPrepassSeededProbe,
    );
    const lateRes = addDeferredTwoPhaseLatePasses(
      builder,
      hdrColor,
      mainDepth,
      dgbuf,
      depthHasStencil,
      encodeLate,
    );
    if (!lateRes.ok) return lateRes;
  }
  return addDeferredVisibleSurfaceReadbackIfNeeded(builder, dgbuf, emitVisibleSurfaceReadback);
}

export function addDeferredLightingPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  dgbuf: DeferredGBufferTargets,
  contactMask?: KernelGraphTextureHandle,
  lightFunctionAtlas?: KernelGraphTextureHandle,
  spotShadowDepth?: KernelGraphTextureHandle,
  pointShadowDepth?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const withRefl = dgbuf.reflectionFallback !== undefined && dgbuf.specularResponse !== undefined;
  const withSss = dgbuf.subsurfaceDiffuse !== undefined;
  let gbufBg: BindingSetId = 0 as BindingSetId;
  const viewOffsetU32 = new Uint32Array(1);
  const lightingProgram = (frame: KernelStandardPipelineFrame) => {
    const shaders = frame.shaders;
    if (frame.virtualShadowMapPlan?.active) {
      if (withSss)
        return withRefl
          ? shaders.deferredLightingVsmReflectionsSubsurface
          : shaders.deferredLightingVsmSubsurface;
      return withRefl ? shaders.deferredLightingVsmReflections : shaders.deferredLightingVsm;
    }
    return withSss
      ? withRefl
        ? (shaders.deferredLightingReflectionsSubsurface ?? shaders.deferredLightingReflections)
        : (shaders.deferredLightingSubsurface ?? shaders.deferredLighting)
      : withRefl
        ? shaders.deferredLightingReflections
        : shaders.deferredLighting;
  };
  return builder.addRasterPass('standard-deferred-lighting', {
    when: (frame) => !frame.compositeOnly && lightingProgram(frame) !== 0,
    reads: [
      dgbuf.normalPacked,
      dgbuf.specular,
      dgbuf.albedo,
      ...(dgbuf.context !== undefined ? [dgbuf.context] : []),
      ...(dgbuf.receiver !== undefined ? [dgbuf.receiver] : []),
      depthView,
      ...(dgbuf.screenAo !== undefined ? [dgbuf.screenAo] : []),
      ...(dgbuf.temporal !== undefined ? [dgbuf.temporal] : []),
      ...(shadowDepth !== undefined ? [shadowDepth] : []),
      ...(spotShadowDepth !== undefined ? [spotShadowDepth] : []),
      ...(pointShadowDepth !== undefined ? [pointShadowDepth] : []),
      ...(contactMask !== undefined ? [contactMask] : []),
      ...(lightFunctionAtlas !== undefined ? [lightFunctionAtlas] : []),
    ],
    colorAttachments: [
      { target: hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ...(withRefl
        ? [
            {
              target: dgbuf.reflectionFallback,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
            {
              target: dgbuf.specularResponse,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
      ...(withSss
        ? [
            {
              target: dgbuf.subsurfaceDiffuse,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
    ],
    prepare(frame, res) {
      prepareScene4BglBindings(frame, res, false, shadowDepth, undefined, contactMask);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, dgbuf.normalPacked);
      res.bindTexture(b, 1, dgbuf.specular);
      res.bindTexture(b, 2, dgbuf.albedo);
      res.bindTexture(b, 3, dgbuf.context ?? dgbuf.albedo);
      res.bindTexture(b, 4, dgbuf.receiver ?? dgbuf.normalPacked);
      if (dgbuf.screenAo !== undefined) {
        res.bindTexture(b, 6, dgbuf.screenAo);
      } else {
        b.bindTexture(6, frame.defaultWhiteTexture);
      }
      b.bindSampler(7, frame.postSampler);
      res.bindTexture(b, 8, depthView);
      gbufBg = b.finish();
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      const shader = lightingProgram(frame);
      const litAttachId = withSss ? (withRefl ? 13 : 12) : withRefl ? 8 : 7;
      pass.setShaderPipeline(shader, 0, litAttachId, 0);
      viewOffsetU32[0] = frame.viewUniformOffset;
      pass.setBindGroup(0, frame.shadowBindSet as BindingSetId, viewOffsetU32);
      pass.setBindGroup(1, gbufBg);
      pass.draw(3, 1, 0, 0);
    },
  });
}

export function addDeferredForwardOpaquePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasStencil: boolean,
  lightFunctionAtlas?: KernelGraphTextureHandle,
  occlusionEnabled = false,
  retest = false,
  spotShadowDepth?: KernelGraphTextureHandle,
  pointShadowDepth?: KernelGraphTextureHandle,
  deferredSsao?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const partition = createDeferredQueuePartition();
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (spotShadowDepth !== undefined) reads.push(spotShadowDepth);
  if (pointShadowDepth !== undefined) reads.push(pointShadowDepth);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  if (deferredSsao !== undefined) reads.push(deferredSsao);
  return builder.addRasterPass(
    retest ? 'standard-deferred-forward-opaque-retest' : 'standard-deferred-forward-opaque',
    {
      when: retest
        ? (frame) =>
            !frame.compositeOnly &&
            frame.shaders.pbrForwardOpaque !== 0 &&
            frame.occlusionIndirect?.() === true
        : (frame) => !frame.compositeOnly && frame.shaders.pbrForwardOpaque !== 0,
      ...(reads.length > 0 ? { reads } : {}),
      colorAttachments: [
        { target: hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      depthAttachment: {
        target: mainDepth,
        loadOp: 'load',
        storeOp: 'store',
        ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
      },
      ...(retest
        ? {
            encode(pass, frame) {
              applyPassViewportScissor(pass, frame);
              if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
              pass.drawOcclusionRetest();
            },
          }
        : {
            prepare(frame, res) {
              prepareScene4BglBindings(
                frame,
                res,
                false,
                shadowDepth,
                undefined,
                undefined,
                undefined,
                undefined,
                deferredSsao,
              );
            },
            encode(pass, frame) {
              if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
              applyPassViewportScissor(pass, frame);
              const mask = frame.camera.cullMask ?? 0xffff_ffff;
              const occlusionFlags =
                occlusionEnabled && frame.occlusionCandidates
                  ? DRAW_FLAG_INSTANCING |
                    DRAW_FLAG_OCCLUSION_CANDIDATES |
                    (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
                  : DRAW_FLAG_INSTANCING;
              if (frame.unfoggedOpaque === true) {
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: occlusionFlags,
                  queueMin: UNFOGGED_RIGID_CUSTOM_QUEUE,
                  queueMax: UNFOGGED_RIGID_CUSTOM_QUEUE,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  passAttachmentId: 2,
                });
              }
              pass.drawRenderers({
                cullId: frame.mainCullId,
                passTag: PASS_TAG_FORWARD_OPAQUE,
                sortMode: SORT_MATERIAL_PSO,
                drawFlags: occlusionFlags,
                queueMin: 2346,
                queueMax: 2347,
                layerMask: mask,
                viewUniformOffset: frame.viewUniformOffset,
                viewUniformLength: frame.viewUniformLength,
                extraBindings: frame.shadowBindSet,
                passAttachmentId: 2,
              });
              const usedIndirectForwardOnly =
                !(occlusionEnabled && frame.occlusionCandidates) &&
                frame.geometryLane !== 'direct' &&
                frame.encodeDirectRowIndirectDraws?.(pass, {
                  queueMin: 2348,
                  queueMax: 2348,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  overrideShader: frame.shaders.pbrForwardOpaque,
                  passAttachmentId: 2,
                  viewProj: frame.camera.viewProj,
                }) === true;
              if (!usedIndirectForwardOnly) {
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: occlusionFlags,
                  queueMin: 2348,
                  queueMax: 2348,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  overrideShader: frame.shaders.pbrForwardOpaque,
                  passAttachmentId: 2,
                });
              }
              const emitFwdCustomUnexcluded = (rangeMin: number, rangeMax: number) => {
                forEachUnexcludedQueueRange(
                  rangeMin,
                  rangeMax,
                  frame.customDeferredGbufferQueues,
                  () => true,
                  (qMin, qMax) => {
                    pass.drawRenderers({
                      cullId: frame.mainCullId,
                      passTag: PASS_TAG_FORWARD_OPAQUE,
                      sortMode: SORT_MATERIAL_PSO,
                      drawFlags: DRAW_FLAG_INSTANCING,
                      queueMin: qMin,
                      queueMax: qMax,
                      layerMask: mask,
                      viewUniformOffset: frame.viewUniformOffset,
                      viewUniformLength: frame.viewUniformLength,
                      extraBindings: frame.shadowBindSet,
                      passAttachmentId: 2,
                    });
                  },
                );
              };
              emitFwdCustomUnexcluded(2350, 2449);
              emitFwdCustomUnexcluded(2491, 2500);
              emitForwardOnlyCustomDraws(
                pass,
                frame,
                partition(frame).forwardOnly,
                mask,
                occlusionFlags,
              );
              if (frame.skinnedObjectCount > 0) {
                if (frame.unfoggedOpaque === true) {
                  pass.drawRenderers({
                    cullId: frame.mainCullId,
                    passTag: PASS_TAG_FORWARD_OPAQUE,
                    sortMode: SORT_MATERIAL_PSO,
                    drawFlags: DRAW_FLAG_INSTANCING,
                    queueMin: UNFOGGED_SKINNED_CUSTOM_QUEUE,
                    queueMax: UNFOGGED_SKINNED_CUSTOM_QUEUE,
                    layerMask: mask,
                    viewUniformOffset: frame.viewUniformOffset,
                    viewUniformLength: frame.viewUniformLength,
                    extraBindings: frame.shadowBindSet,
                    passAttachmentId: 2,
                  });
                }
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: DRAW_FLAG_INSTANCING,
                  queueMin: 2488,
                  queueMax: 2489,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  passAttachmentId: 2,
                });
              }
            },
          }),
    },
  );
}

const PASS_ATTACHMENT_ID_DEFERRED_FORWARD_ONLY_GBUFFER = 15;

/**
 * Lightweight depth-equal GBuffer fill pass for Deferred Forward-Only lit opaque materials
 * (Anisotropy, Sheen/Cloth, Iridescence, Hair, Eye, `clearcoatNormalTexture`, custom shaders)
 * when DynamicGi HWRT is active. Writes base normal/albedo/specular/context (16–24 B/sample MRT,
 * discarding unlit materials) so downstream `kernel.dynamic-gi` in `after-opaque` computes full
 * Screen Probe GI, Short-Range AO, and Reflections for Forward-Only surfaces without double-counting IBL.
 */
export function addDeferredForwardOnlyGbufferPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  compact: boolean,
  hasStencil: boolean,
): Result<void, KernelError> {
  if (dgbuf.context === undefined) return ok(undefined);
  const depthHasStencil = hasStencil || depthFormatHasStencil(mainDepth.format);
  const partition = createDeferredQueuePartition();
  const colorAttachments = [
    { target: dgbuf.normalPacked, loadOp: 'load' as const, storeOp: 'store' as const },
    { target: dgbuf.specular, loadOp: 'load' as const, storeOp: 'store' as const },
    { target: dgbuf.albedo, loadOp: 'load' as const, storeOp: 'store' as const },
    { target: dgbuf.context, loadOp: 'load' as const, storeOp: 'store' as const },
  ];
  return builder.addRasterPass('standard-deferred-forward-only-gbuffer', {
    when: (frame) =>
      !frame.compositeOnly &&
      frame.supportsScene4Bgl &&
      !frame.skipScene4BglDraw &&
      frame.dynamicGiOpaqueIndirectActive === true,
    colorAttachments,
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    encode(pass, frame) {
      const rigidShader = compact
        ? frame.shaders.deferredForwardOnlyGbufferCompact
        : frame.shaders.deferredForwardOnlyGbufferFull;
      if (rigidShader === undefined || rigidShader === 0) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const drawQ = (qMin: number, qMax: number, shader: ShaderProgramId) => {
        if (qMin > qMax || shader === 0) return;
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: qMin,
          queueMax: qMax,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: shader,
          passAttachmentId: PASS_ATTACHMENT_ID_DEFERRED_FORWARD_ONLY_GBUFFER,
        });
      };
      if (frame.unfoggedOpaque === true) {
        drawQ(UNFOGGED_RIGID_CUSTOM_QUEUE, UNFOGGED_RIGID_CUSTOM_QUEUE, rigidShader);
      }
      drawQ(2346, 2348, rigidShader);
      const emitUnexcluded = (rangeMin: number, rangeMax: number) => {
        forEachUnexcludedQueueRange(
          rangeMin,
          rangeMax,
          frame.customDeferredGbufferQueues,
          () => true,
          (qMin, qMax) => drawQ(qMin, qMax, rigidShader),
        );
      };
      emitUnexcluded(2350, 2449);
      emitUnexcluded(2491, 2500);
      const fwdOnly = partition(frame).forwardOnly;
      for (let i = 0; i < fwdOnly.length; i++) {
        const entry = fwdOnly[i];
        if (entry !== undefined) drawQ(entry.queue, entry.queue, rigidShader);
      }
      if (frame.skinnedObjectCount > 0) {
        const skinnedShader = compact
          ? frame.shaders.deferredForwardOnlyGbufferCompactSkinned
          : frame.shaders.deferredForwardOnlyGbufferFullSkinned;
        if (skinnedShader !== undefined && skinnedShader !== 0) {
          if (frame.unfoggedOpaque === true) {
            drawQ(UNFOGGED_SKINNED_CUSTOM_QUEUE, UNFOGGED_SKINNED_CUSTOM_QUEUE, skinnedShader);
          }
          drawQ(2488, 2489, skinnedShader);
        }
      }
    },
  });
}

function encodeDeferredSceneDataDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  shader: ShaderProgramId,
): void {
  if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
  applyPassViewportScissor(pass, frame);
  const mask = frame.camera.cullMask ?? 0xffff_ffff;
  if (frame.geometryLane !== 'direct' && frame.encodeDirectRowIndirectDraws !== undefined) {
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_OPAQUE,
      sortMode: SORT_FRONT_TO_BACK,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin: 0,
      queueMax: 2347,
      layerMask: mask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      overrideShader: shader,
      passAttachmentId: 2,
    });
    if (
      !frame.encodeDirectRowIndirectDraws(pass, {
        queueMin: 2348,
        queueMax: 2348,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        extraBindings: 0,
        overrideShader: shader,
        passAttachmentId: 2,
        viewProj: frame.camera.viewProj,
      })
    ) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_OPAQUE,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2348,
        queueMax: 2348,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: shader,
        passAttachmentId: 2,
      });
    }
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_OPAQUE,
      sortMode: SORT_FRONT_TO_BACK,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin: 2349,
      queueMax: 2500,
      layerMask: mask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      overrideShader: shader,
      passAttachmentId: 2,
    });
    return;
  }
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_FORWARD_OPAQUE,
    sortMode: SORT_FRONT_TO_BACK,
    drawFlags: DRAW_FLAG_INSTANCING,
    queueMin: 0,
    queueMax: 2500,
    layerMask: mask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    overrideShader: shader,
    passAttachmentId: 2,
  });
}

export function addDeferredSceneDataPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  hasStencil: boolean,
  existingTemporal?: KernelGraphTextureHandle,
  clearExisting = false,
  isMsaa = false,
): Result<void, KernelError> {
  let sdTarget: KernelGraphTextureHandle;
  if (existingTemporal !== undefined) {
    sdTarget = existingTemporal;
  } else {
    const sdTargetRes = builder.importTexture(
      'standard-scene-temporal',
      { format: hdrFormat === 'rgba8unorm' ? 'rgba8unorm' : 'rgba16float' },
      (frame) => frame.deferredSceneDataTextureId ?? (0 as TextureOrTempId),
    );
    if (!sdTargetRes.ok) return sdTargetRes;
    sdTarget = sdTargetRes.value;
  }
  const sdClusterRowBgs: BindingSetId[] = [];
  const pickShader = (frame: KernelStandardPipelineFrame): ShaderProgramId =>
    isMsaa
      ? (frame.shaders.sceneDataTemporalMsaa ?? frame.shaders.sceneDataTemporal)
      : frame.shaders.sceneDataTemporal;
  return builder.addRasterPass(isMsaa ? 'standard-scene-data-msaa' : 'standard-scene-data', {
    when: (frame) =>
      !frame.compositeOnly &&
      pickShader(frame) !== 0 &&
      (existingTemporal !== undefined || frame.deferredSceneDataTextureId !== undefined),
    colorAttachments: [
      existingTemporal !== undefined && !clearExisting
        ? { target: sdTarget, loadOp: 'load', storeOp: 'store' }
        : { target: sdTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, -1, 1] },
    ],
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    prepare(frame, res) {
      prepareClusterLodRowSliceBindings(res, frame.clusterLodMainPlan?.draws, sdClusterRowBgs);
    },
    encode(pass, frame) {
      const sh = pickShader(frame);
      encodeDeferredSceneDataDraws(pass, frame, sh);
      if (sdClusterRowBgs.length > 0) {
        encodeClusterLodPairedIndirectDraws(
          pass,
          frame.clusterLodMainPlan?.draws,
          sdClusterRowBgs,
          {
            consumer: 'sceneData',
            viewUniformOffset: frame.viewUniformOffset,
            extraBindings: 0,
            overrideShader: sh,
            passAttachmentId: 2,
          },
        );
      }
    },
  });
}
