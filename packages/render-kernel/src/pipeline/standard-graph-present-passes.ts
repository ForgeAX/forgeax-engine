import type { KernelError, Result } from '../errors.js';
import type { KernelGraphTextureHandle, KernelRenderGraphBuilderLike } from '../graph/types.js';
import type { BindingSetId } from '../handles.js';
import type { KernelStandardPipelineFrame } from './types.js';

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

export function depthFormatHasStencil(format: GPUTextureFormat): boolean {
  return format === 'depth24plus-stencil8' || format === 'depth32float-stencil8';
}
