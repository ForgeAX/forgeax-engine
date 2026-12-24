import type {
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import { type BindingSetId, type KernelError, ok, type Result } from './kernel-primitives.js';
import type { KernelStandardPipelineFrame } from './pipeline-types.js';

const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

/**
 * Resolves multisampled (or copies single-sample) Reverse-Z depth into a 1x depth attachment
 * (`fs_resolve_depth` colorless with zero dummy color target, OR paired `fs_resolve_surface`
 * resolving matching `sourceTemporal` sample into `dstTemporal`).
 */
const FORWARD_SCREEN_DEPTH_RESOLVE_LABEL = 'forward-screen-depth-resolve';

export function addDepthResolvePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  sourceDepth: KernelGraphTextureHandle,
  dstDepth: KernelGraphTextureHandle,
  passName = FORWARD_SCREEN_DEPTH_RESOLVE_LABEL,
  isMsaa = true,
  options?: {
    readonly sourceTemporal?: KernelGraphTextureHandle | undefined;
    readonly dstTemporal?: KernelGraphTextureHandle | undefined;
    readonly compositeOnly?: boolean | undefined;
  },
): Result<void, KernelError> {
  const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
  const srcTemporal = isMsaa ? options?.sourceTemporal : undefined;
  const dstTemporal = srcTemporal !== undefined ? options?.dstTemporal : undefined;
  const pairedTemporal = srcTemporal !== undefined && dstTemporal !== undefined;
  const dstHasStencil = depthFormatHasStencil(dstDepth.format);
  let bg = 0;
  return builder.addRasterPass(passName, {
    ...(options?.compositeOnly === true ? { when: () => false } : {}),
    reads: pairedTemporal ? [depthView, srcTemporal] : [depthView],
    colorAttachments: pairedTemporal
      ? [
          {
            target: dstTemporal,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, -1, 1],
          },
        ]
      : [],
    depthAttachment: {
      target: dstDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(dstHasStencil
        ? { stencilLoadOp: 'clear' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      if (pairedTemporal) {
        res.bindTexture(b, 1, srcTemporal);
      }
      bg = b.finish();
    },
    encode(pass, frame) {
      const shader = pairedTemporal
        ? (frame.shaders.depthResolveMsaaSurface ?? frame.shaders.depthResolveMsaa)
        : isMsaa
          ? frame.shaders.depthResolveMsaa
          : (frame.shaders.depthCopyColorless ?? frame.shaders.shadowTileExtract);
      pass.drawFullscreen(shader, bg as BindingSetId);
    },
  });
}

export function addPlanarDepthPrefilterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcColor: KernelGraphTextureHandle,
  srcDepth: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
  passName = 'standard-planar-depth-prefilter',
): Result<void, KernelError> {
  const depthView = builder.view(srcDepth, { aspect: 'depth-only' });
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: (frame) =>
      !frame.compositeOnly &&
      frame.planarDepthPrefilterShader !== undefined &&
      frame.planarDepthPrefilterShader !== 0 &&
      frame.planarDepthPrefilterUboBytes !== undefined,
    reads: [srcColor, depthView],
    colorAttachments: [
      {
        target: dstOutput,
        arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
        mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    prepare(frame, res) {
      const ubo = frame.planarDepthPrefilterUboBytes;
      if (ubo === undefined) return;
      const slice = res.writeUniform(ubo);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      res.bindTexture(b, 1, depthView);
      b.bindSampler(2, frame.postSampler);
      b.bindUniformSlice(3, slice.offset, slice.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      const sid = frame.planarDepthPrefilterShader;
      if (sid !== undefined && sid !== 0) {
        pass.drawFullscreen(sid, bg as BindingSetId);
      }
    },
  });
}

export function addPresentBlitPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
  passName = 'standard-present-copy',
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcLdr],
    colorAttachments: [
      {
        target: dstOutput,
        arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
        mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLdr);
      b.bindSampler(1, frame.postSampler);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.presentBlitOutput, bg as BindingSetId);
    },
  });
}

export function addDebugAndUiOverlayPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: Pick<
    import('./standard-graph-passes.js').KernelStandardGraphTopology,
    'hasDebugLines' | 'hasUiOverlay' | 'nativeUi'
  >,
  debugColorTarget: KernelGraphTextureHandle,
  debugDepth: KernelGraphTextureHandle,
  finalTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  if (topology.hasDebugLines) {
    const dbgScratch = new Float32Array(20);
    const dbgScratchBytes = new Uint8Array(dbgScratch.buffer);
    let dbgBg = 0;
    const hasDepthStencil = depthFormatHasStencil(debugDepth.format);
    const dbgRes = builder.addRasterPass('standard-debug-lines', {
      when: (frame) => !frame.compositeOnly,
      colorAttachments: [{ target: debugColorTarget, loadOp: 'load', storeOp: 'store' }],
      depthAttachment: {
        target: debugDepth,
        loadOp: 'load',
        storeOp: 'store',
        ...(hasDepthStencil
          ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
          : {}),
      },
      prepare(frame, res) {
        dbgScratch.set(frame.camera.viewProj, 0);
        dbgScratch[16] = frame.camera.exposure ?? 1.0;
        const u = res.writeUniform(dbgScratchBytes);
        dbgBg = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
      },
      encode(pass, frame) {
        if (frame.debugLineBuffer === undefined || frame.debugLineVertexCount <= 0) return;
        pass.setShaderPipeline(frame.shaders.debugLines, 0, 2, 1);
        pass.setBindGroup(0, dbgBg as BindingSetId);
        pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, frame.debugLineBuffer);
        pass.draw(frame.debugLineVertexCount, 1, 0, 0);
      },
    });
    if (!dbgRes.ok) return dbgRes;
  }
  if (topology.hasUiOverlay) {
    let nativeOutput: KernelGraphTextureHandle | undefined;
    if (topology.nativeUi !== undefined) {
      const target = builder.importTexture(
        'native-ui-output',
        { format: 'rgba8unorm' },
        (frame) => {
          if (frame.uiOverlayTexId === undefined) throw new Error('Missing native UI target');
          return frame.uiOverlayTexId;
        },
      );
      if (!target.ok) return target;
      const native = builder.addNativeUiPass('screen-native-ui', {
        backdrop: finalTarget,
        output: target.value,
      });
      // Layered Blitz draws directly over the scene. A full-scene Vello recording
      // instead populates the dynamic texture sampled by the ordinary overlay.
      if (!native.ok || topology.nativeUi === 'compositor') return native;
      nativeOutput = target.value;
    }
    let uiBg = 0;
    const uiRes = builder.addRasterPass('screen-ui-composite', {
      ...(nativeOutput === undefined ? {} : { reads: [nativeOutput] }),
      colorAttachments: [{ target: finalTarget, loadOp: 'load', storeOp: 'store' }],
      prepare(frame, res) {
        if (!frame.uiOverlayActive || frame.uiOverlayTexId === undefined) {
          uiBg = 0;
          return;
        }
        uiBg = res
          .beginBindingSet()
          .bindDynamicTexture(0, frame.uiOverlayTexId)
          .bindSampler(1, frame.postSampler)
          .finish();
      },
      encode(pass, frame) {
        if (uiBg === 0) return;
        pass.drawFullscreen(frame.shaders.uiOverlayOutput, uiBg as BindingSetId);
      },
    });
    if (!uiRes.ok) return uiRes;
  }
  return ok(undefined);
}

export function depthFormatHasStencil(format: GPUTextureFormat): boolean {
  return format === 'depth24plus-stencil8' || format === 'depth32float-stencil8';
}
