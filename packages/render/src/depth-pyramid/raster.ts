import {
  addKernelDepthPyramidPasses,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidShaders,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';

export interface FragmentDepthPyramidInputs {
  readonly label?: string | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly paddedView?: boolean | undefined;
  readonly mipLevelLimit?: number | undefined;
  readonly shaders: KernelDepthPyramidShaders;
}

/**
 * Portable WebGL2 / fragment-lane HZB depth pyramid builder on `KernelRenderGraph`.
 * Emits `hzb-seed` and `hzb-reduce-1..N` fullscreen raster passes into `r32float` mips.
 */
export function addFragmentDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  inputs: FragmentDepthPyramidInputs,
): Result<KernelDepthPyramidGraphOutput, KernelError> {
  return addKernelDepthPyramidPasses(builder, {
    label: inputs.label ?? 'hzb',
    depth: inputs.depth,
    width: inputs.width,
    height: inputs.height,
    paddedView: inputs.paddedView ?? true,
    mipLevelLimit: inputs.mipLevelLimit,
    supportsCompute: false,
    shaders: inputs.shaders,
  });
}
