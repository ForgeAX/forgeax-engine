// Extracted transmission backdrop sequence and forward MRT GBuffer pass builders
// shared with `standard-graph-passes.ts`.

import {
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod/cluster-lod-graph-passes.js';
import {
  COLOR_DOMAIN_LINEAR_HDR,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_SEEDED_DEPTH,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from './command-stream.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import type { BindingSetId, KernelError, Result, ShaderProgramId } from './kernel-primitives.js';
import { PASS_TAG_FORWARD_OPAQUE } from './kernel-primitives.js';
import {
  addTransparentScenePass,
  applyPassViewportScissor,
  depthFormatHasStencil,
  forEachUnexcludedQueueRange,
  type KernelStandardGraphTopology,
  type StandardGBufferTargets,
  type StandardGraphTargets,
  type TransparentLumenExtras,
} from './standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from './types.js';

function buildTransmissionLumenExtras(
  allocated: StandardGraphTargets,
  fallbackBackdrop: KernelGraphTextureHandle | undefined,
): TransparentLumenExtras | undefined {
  const lumenHzb =
    allocated.targets.extras.lumenFrontLayerDepth ?? allocated.targets.extras.lumenHzbRaw;
  const lumenFrontRefl = allocated.targets.extras.lumenFrontLayerRefl;
  const lumenGi =
    allocated.targets.extras.lumenTranslucencyRcAtlas ??
    allocated.targets.extras.lumenTranslucencyGi;
  const volFog3d = allocated.targets.extras['volumetric-fog-integrated-3d'];
  if (
    lumenFrontRefl === undefined &&
    lumenGi === undefined &&
    lumenHzb === undefined &&
    volFog3d === undefined
  ) {
    return undefined;
  }
  return {
    hzb: lumenHzb,
    ssrBackdrop: lumenFrontRefl ?? fallbackBackdrop,
    translucencyGi: lumenGi,
    volumetricFog3d: volFog3d,
  };
}

export function addTransmissionScenePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  transpTargets: readonly KernelGraphTextureHandle[],
  transpResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  preResolvedBackdrop?: KernelGraphTextureHandle,
  explicitQueueRange?: readonly [number, number],
): Result<void, KernelError> {
  const hasImportedColor = topology.directTargetOutput === true;
  const hasStencil = topology.hasStencil === true;
  const compositeOnly = topology.compositeOnly === true;
  const composedColor = isMsaa ? allocated.hdrColor : allocated.targets.currentColor;
  let backdropTex: KernelGraphTextureHandle;
  if (preResolvedBackdrop !== undefined) {
    backdropTex = preResolvedBackdrop;
  } else {
    const backdropRes = builder.createTexture('standard-transmission-bg', {
      format: composedColor.format,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      mipLevelCount: 0,
      fullMipChain: true,
    });
    if (!backdropRes.ok) return backdropRes;
    backdropTex = backdropRes.value;
  }

  const preLumenExtras = buildTransmissionLumenExtras(
    allocated,
    preResolvedBackdrop ?? allocated.opaqueColorSnapshot,
  );
  const postBackdropLumenExtras = buildTransmissionLumenExtras(allocated, backdropTex);

  const pre = addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    'standard-transparent-pre',
    undefined,
    (frame) => [0, frame.camera.transmissionPreEnd ?? 0],
    (frame) => (frame.camera.transmissionPreEnd ?? 0) > 0,
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    explicitQueueRange,
    compositeOnly,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    'pre',
    preLumenExtras,
  );
  if (!pre.ok) return pre;

  const copy1 = builder.addCopyTexturePass('standard-transmission-copy-1', {
    source: composedColor,
    destination: backdropTex,
    ...(preResolvedBackdrop === undefined
      ? {}
      : {
          when: (frame) => (frame.camera.transmissionPreEnd ?? 0) > 0,
        }),
  });
  if (!copy1.ok) return copy1;

  const mipgen1 = builder.addMipGenPass(
    'standard-transmission-mipgen-1',
    backdropTex,
    (frame) => frame.camera.hasRoughTransmission !== false,
  );
  if (!mipgen1.ok) return mipgen1;

  const back = addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    'standard-transmission-back',
    backdropTex,
    (frame) => [frame.camera.transmissionPreEnd ?? 0, frame.camera.transmissionBackEnd ?? 0],
    (frame) => (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0),
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    explicitQueueRange,
    compositeOnly,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    'back',
    postBackdropLumenExtras,
  );
  if (!back.ok) return back;

  const copy2 = builder.addCopyTexturePass('standard-transmission-copy-2', {
    source: composedColor,
    destination: backdropTex,
    when: (frame) =>
      (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0),
  });
  if (!copy2.ok) return copy2;

  const mipgen2 = builder.addMipGenPass(
    'standard-transmission-mipgen-2',
    backdropTex,
    (frame) =>
      (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0) &&
      frame.camera.hasRoughTransmission !== false,
  );
  if (!mipgen2.ok) return mipgen2;

  const finalQueueRange =
    explicitQueueRange ?? (topology.hasWaterSlw === true ? [2551, 5000] : undefined);
  return addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    topology.hasDebugLines,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    topology.hasSingleLayerMedium === true
      ? 'single-layer-medium-color'
      : 'standard-forward-transparent',
    backdropTex,
    (frame) =>
      frame.camera.transparentQueueCount === undefined
        ? undefined
        : [frame.camera.transmissionBackEnd ?? 0, frame.camera.transparentQueueCount],
    undefined,
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    finalQueueRange,
    compositeOnly,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    'front',
    postBackdropLumenExtras,
  );
}

export function addGBufferPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  gbuf: StandardGBufferTargets,
  compact = false,
  depthAlreadySeeded = false,
  decalAtlas?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let decalBindings: BindingSetId | 0 = 0;
  const clusterRows: BindingSetId[] = [];
  let clusterWriters: Map<number, ShaderProgramId> | undefined;
  const attachId = compact ? 4 : 3;
  const depthHasStencil = depthFormatHasStencil(gbuf.depth.format);
  return builder.addRasterPass('standard-gbuffer', {
    reads: decalAtlas ? [decalAtlas] : [],
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [
      { target: gbuf.normal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.diffuse, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.metalRough, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.roughness, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: gbuf.depth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    prepare(frame, res) {
      if (decalAtlas) {
        // The same scene slot as Forward, with an explicit graph lifetime through this pass.
        const bindings = res.beginBindingSet();
        res.bindTexture(bindings, 2, decalAtlas);
        decalBindings = bindings.finish();
      }
      prepareClusterLodRowSliceBindings(res, frame.clusterLodMainPlan?.draws, clusterRows);
      clusterWriters?.clear();
      if (clusterRows.length === 0 || !frame.customGBufferQueues) return;
      for (const entry of frame.customGBufferQueues) {
        if (entry.skinned) continue;
        clusterWriters ??= new Map();
        clusterWriters.set(entry.queue, entry.shaderId);
      }
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const shaders = frame.shaders;
      const gbufShader = decalAtlas
        ? compact
          ? shaders.gbufferCompactDecal
          : shaders.gbufferDecal
        : compact
          ? shaders.gbufferCompact
          : shaders.gbuffer;
      const seededDepth = depthAlreadySeeded || frame.seededDepth === true;
      const drawFlags = seededDepth
        ? DRAW_FLAG_INSTANCING | DRAW_FLAG_SEEDED_DEPTH
        : DRAW_FLAG_INSTANCING;
      const customQueues = frame.customGBufferQueues ?? [];
      const emitBand = (
        minQ: number,
        maxQ: number,
        overrideShader: ShaderProgramId,
        sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
      ) => {
        forEachUnexcludedQueueRange(
          minQ,
          maxQ,
          customQueues,
          () => true,
          (qMin, qMax) => {
            pass.drawRenderers({
              cullId: frame.mainCullId,
              passTag: PASS_TAG_FORWARD_OPAQUE,
              sortMode,
              drawFlags,
              queueMin: qMin,
              queueMax: qMax,
              layerMask: mask,
              viewUniformOffset: frame.viewUniformOffset,
              viewUniformLength: frame.viewUniformLength,
              overrideShader,
              extraBindings: decalBindings,
              passAttachmentId: attachId,
            });
          },
        );
      };
      emitBand(0, 2450, gbufShader, SORT_FRONT_TO_BACK);
      emitBand(2491, 2500, gbufShader, SORT_MATERIAL_PSO);
      if (frame.skinnedObjectCount > 0) {
        const skinned = decalAtlas
          ? compact
            ? shaders.gbufferCompactDecalSkinned
            : shaders.gbufferDecalSkinned
          : compact
            ? shaders.gbufferCompactSkinned
            : shaders.gbufferSkinned;
        emitBand(2451, 2490, skinned, SORT_MATERIAL_PSO);
      }
      for (let i = 0; i < customQueues.length; i++) {
        const entry = customQueues[i];
        if (entry === undefined || (entry.skinned === true && frame.skinnedObjectCount <= 0))
          continue;
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags,
          queueMin: entry.queue,
          queueMax: entry.queue,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: entry.shaderId,
          passAttachmentId: attachId,
        });
      }
      if (clusterRows.length > 0) {
        // Admitted rigid clusters leave the ordinary queues. Replay the opaque cut
        // with the GBuffer writer for the material's original queue.
        encodeClusterLodPairedIndirectDraws(pass, frame.clusterLodMainPlan?.draws, clusterRows, {
          consumer: 'gbuffer',
          viewUniformOffset: frame.viewUniformOffset,
          extraBindings: decalBindings,
          passAttachmentId: attachId,
          seededDepth,
          overrideShader: gbufShader,
          resolveDrawShader: clusterWriters?.size
            ? (draw) =>
                draw.baseQueue === undefined
                  ? gbufShader
                  : (clusterWriters?.get(draw.baseQueue) ?? gbufShader)
            : undefined,
        });
      }
    },
  });
}
