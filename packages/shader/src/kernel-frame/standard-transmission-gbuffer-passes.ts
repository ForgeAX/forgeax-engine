// Extracted transmission backdrop sequence and forward MRT GBuffer pass builders
// shared with `standard-graph-passes.ts`.

import { TRANSMISSION_MIP_DOWNSAMPLE_WGSL } from '../kernel/wgsl-slices/transmission-mip-downsample.js';
import {
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod/cluster-lod-draw-encode.js';
import {
  COLOR_DOMAIN_LINEAR_HDR,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_SEEDED_DEPTH,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from './command-stream.js';
import type {
  KernelAssetApi,
  KernelGraphMipGenFilter,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';

export { TRANSMISSION_MIP_DOWNSAMPLE_WGSL };

/**
 * Registers the pure-raster 13-tap Gaussian/tent downsample shader for transmission
 * backdrop mip chains (`rgba16float` / `rgba8unorm`, WebGPU + WebGL2 compatible).
 */
export function createTransmissionMipDownsampleShader(
  assets: Pick<KernelAssetApi, 'registerShaderProgram'>,
  format: GPUTextureFormat = 'rgba16float',
  label = 'standard.transmission-mip-downsample',
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code: TRANSMISSION_MIP_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [format],
    label,
  });
}

function resolveTransmissionMipFilter(
  frame: KernelStandardPipelineFrame,
  format: GPUTextureFormat,
): KernelGraphMipGenFilter | undefined {
  const shaderId = frame.getTransmissionMipDownsampleShader?.(format);
  if (shaderId === undefined || shaderId === 0) return undefined;
  return { shaderId, samplerId: frame.postSampler };
}

import type { BindingSetId, KernelError, Result, ShaderProgramId } from './kernel-primitives.js';
import { PASS_TAG_FORWARD_OPAQUE } from './kernel-primitives.js';
import { resolveRenderScaledExtent } from './math.js';
import { hasPassShaderDescriptor, resolveShaderForPass } from './pass-shader-resolution.js';
import {
  addTransparentScenePass,
  applyPassViewportScissor,
  depthFormatHasStencil,
  forEachUnexcludedQueueRange,
  type KernelStandardGraphTopology,
  type StandardGBufferTargets,
  type StandardGraphTargets,
  type TransparentDynamicGiExtras,
} from './standard-graph-passes.js';
import { type KernelStandardPipelineFrame, shouldRenderStandardTransparentPass } from './types.js';

function buildTransmissionDynamicGiExtras(
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  fallbackBackdrop: KernelGraphTextureHandle | undefined,
): TransparentDynamicGiExtras | undefined {
  const rawHzb = allocated.targets.extras.dynamicGiHzbRaw;
  const dynamicGiHzb = allocated.targets.extras.dynamicGiFrontLayerDepth ?? rawHzb;
  const dynamicGiFrontRefl = allocated.targets.extras.dynamicGiFrontLayerRefl;
  const isDynamicGiReflActive = allocated.targets.extraMeta?.dynamicGiReflectionsActive as
    | (() => boolean)
    | undefined;
  const isFrontLayerActive = (allocated.targets.extraMeta?.dynamicGiFrontLayerReflectionsActive ??
    isDynamicGiReflActive) as (() => boolean) | undefined;
  const useInlineSsrFallback = () =>
    topology.forwardInlineSsr === true && isDynamicGiReflActive?.() !== true;
  const dynamicGiGi =
    allocated.targets.extras.dynamicGiTranslucencyRcAtlas ??
    allocated.targets.extras.dynamicGiTranslucencyGi;
  const volFog3d = allocated.targets.extras['volumetric-fog-integrated-3d'];
  if (
    dynamicGiFrontRefl === undefined &&
    dynamicGiGi === undefined &&
    dynamicGiHzb === undefined &&
    volFog3d === undefined
  ) {
    return undefined;
  }
  return {
    hzb: dynamicGiHzb,
    ssrBackdrop: dynamicGiFrontRefl ?? fallbackBackdrop,
    ...(dynamicGiFrontRefl !== undefined && isFrontLayerActive !== undefined
      ? {
          fallbackHzb: rawHzb,
          fallbackSsrBackdrop: fallbackBackdrop,
          isFrontLayerActive,
          useInlineSsrFallback,
        }
      : {}),
    translucencyGi: dynamicGiGi,
    volumetricFog3d: volFog3d,
  };
}

function resolveInternalSceneSizeDesc(topology: KernelStandardGraphTopology): {
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
} {
  const scaledDirect =
    topology.directTargetOutput === true &&
    !topology.hasExternalOutputTarget &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999;
  if (
    (topology.directTargetOutput === true && !scaledDirect) ||
    topology.renderScale === undefined ||
    topology.renderScale >= 0.999
  ) {
    return {};
  }
  if (topology.surfaceWidth !== undefined && topology.surfaceHeight !== undefined) {
    const extent = resolveRenderScaledExtent(
      topology.surfaceWidth,
      topology.surfaceHeight,
      topology.renderScale,
      topology.fixedSceneScale,
    );
    return { width: extent.width, height: extent.height };
  }
  return {
    scale: topology.fixedSceneScale
      ? topology.renderScale
      : Math.max(0.5, Math.min(1, topology.renderScale)),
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
      ...resolveInternalSceneSizeDesc(topology),
    });
    if (!backdropRes.ok) return backdropRes;
    backdropTex = backdropRes.value;
  }

  const preDynamicGiExtras = buildTransmissionDynamicGiExtras(
    topology,
    allocated,
    preResolvedBackdrop ?? allocated.opaqueColorSnapshot,
  );
  const postBackdropDynamicGiExtras = buildTransmissionDynamicGiExtras(
    topology,
    allocated,
    backdropTex,
  );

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
    preDynamicGiExtras,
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
    undefined,
    resolveTransmissionMipFilter,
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
    postBackdropDynamicGiExtras,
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
    (frame) => (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0),
    resolveTransmissionMipFilter,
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
    !isMsaa && topology.hasSingleLayerMedium !== true
      ? shouldRenderStandardTransparentPass
      : undefined,
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    finalQueueRange,
    compositeOnly,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    'front',
    postBackdropDynamicGiExtras,
  );
}

function emitCustomForwardGBufferQueues(
  pass: Parameters<
    NonNullable<
      Parameters<
        KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
      >[1]['encode']
    >
  >[0],
  frame: KernelStandardPipelineFrame,
  customQueues: NonNullable<KernelStandardPipelineFrame['customGBufferQueues']>,
  mask: number,
  drawFlags: number,
  attachId: number,
  gbufShader: ShaderProgramId,
  skinnedGbufShader: ShaderProgramId | undefined,
): void {
  for (let i = 0; i < customQueues.length; i++) {
    const entry = customQueues[i];
    if (entry === undefined || (entry.skinned === true && frame.skinnedObjectCount <= 0)) {
      continue;
    }
    const resolved = resolveShaderForPass(frame, {
      shaderKey: entry.shaderKey,
      shaderId: entry.shaderId,
      fallback: () => (entry.skinned === true ? skinnedGbufShader : gbufShader),
    });
    if (resolved.shaderId === undefined) continue;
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
      overrideShader: resolved.shaderId,
      passAttachmentId: attachId,
    });
  }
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
        const resolved = resolveShaderForPass(frame, {
          shaderKey: entry.shaderKey,
          shaderId: entry.shaderId,
        });
        if (resolved.shaderId === undefined) continue;
        clusterWriters ??= new Map();
        clusterWriters.set(entry.queue, resolved.shaderId);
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
      const hasCustomGbuf = (entry: { readonly queue: number }) => {
        const full = entry as NonNullable<
          KernelStandardPipelineFrame['customGBufferQueues']
        >[number];
        return hasPassShaderDescriptor(full.shaderKey, full.shaderId);
      };
      const emitBand = (
        minQ: number,
        maxQ: number,
        overrideShader: ShaderProgramId,
        sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
      ) => {
        forEachUnexcludedQueueRange(minQ, maxQ, customQueues, hasCustomGbuf, (qMin, qMax) => {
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
        });
      };
      emitBand(0, 2450, gbufShader, SORT_FRONT_TO_BACK);
      emitBand(2491, 2500, gbufShader, SORT_MATERIAL_PSO);
      let skinnedGbufShader: ShaderProgramId | undefined;
      if (frame.skinnedObjectCount > 0) {
        skinnedGbufShader = decalAtlas
          ? compact
            ? shaders.gbufferCompactDecalSkinned
            : shaders.gbufferDecalSkinned
          : compact
            ? shaders.gbufferCompactSkinned
            : shaders.gbufferSkinned;
        emitBand(2451, 2490, skinnedGbufShader, SORT_MATERIAL_PSO);
      }
      emitCustomForwardGBufferQueues(
        pass,
        frame,
        customQueues,
        mask,
        drawFlags,
        attachId,
        gbufShader,
        skinnedGbufShader,
      );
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
