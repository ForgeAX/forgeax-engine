import type {
  BindingSetId,
  KernelError,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  KernelStandardPipelineFrame,
  Result,
  ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-render-kernel';
import { SSR_HIT_COLOR_DOWNSAMPLE_WGSL } from '@forgeax/engine-shader';
import { ssrColorExtent } from './scene-color-input.js';

export { SSR_HIT_COLOR_DOWNSAMPLE_WGSL, ssrColorExtent };

/**
 * Adds a half-resolution linear scene-color downsample pass on `KernelRenderGraph`,
 * feeding either current-frame hit sampling or next-frame previous-color history.
 */
export function addSsrHitColorPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: {
    readonly name: string;
    readonly source: KernelGraphTextureHandle;
    readonly width: number;
    readonly height: number;
    readonly format: GPUTextureFormat;
    readonly shader: ShaderProgramId;
  },
): Result<KernelGraphTextureHandle, KernelError> {
  const extent = ssrColorExtent({ width: options.width, height: options.height });
  const dstRes = builder.createTexture(options.name, {
    format: options.format,
    width: extent.width,
    height: extent.height,
  });
  if (!dstRes.ok) return dstRes;

  let bg: BindingSetId = 0 as BindingSetId;
  const passRes = builder.addRasterPass(options.name, {
    when: (frame) => !frame.compositeOnly,
    reads: [options.source],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, options.source);
      b.bindSampler(1, frame.postSampler);
      bg = b.finish();
    },
    encode(pass) {
      if (bg === 0) return;
      pass.drawFullscreen(options.shader, bg);
    },
  });
  if (!passRes.ok) return passRes;
  return ok(dstRes.value);
}
