import {
  type AddKernelDepthPyramidOptions,
  addKernelDepthPyramidPasses,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidShaders,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelGraphTextureViewHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  buildDepthPyramidPlan,
  DEPTH_PYRAMID_FORMAT,
  type DepthPyramidExtent,
  type DepthPyramidPlan,
} from './plan.js';

export { DEPTH_PYRAMID_FORMAT, type DepthPyramidExtent, type DepthPyramidPlan };

/**
 * Which positive view-distance bound each texel keeps. Consumers must select
 * traversal inequalities for this reduction, including its empty sentinel.
 */
export type DepthPyramidReduction = 'closest' | 'furthest';

export interface DepthPyramid {
  readonly reduction: DepthPyramidReduction;
  readonly plan: DepthPyramidPlan;
  readonly texture: KernelGraphTextureHandle;
  readonly levels: readonly KernelGraphTextureViewHandle[];
  readonly pyramid: KernelGraphTextureViewHandle;
}

export interface DepthPyramidGraphInputs {
  readonly label?: string | undefined;
  readonly reduction?: DepthPyramidReduction | undefined;
  readonly execution?: 'compute' | 'fragment' | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly paddedView?: boolean | undefined;
  readonly mipLevelLimit?: number | undefined;
  readonly multisampled?: boolean | undefined;
  readonly shaders: KernelDepthPyramidShaders;
}

function halfExtent(extent: DepthPyramidExtent): DepthPyramidExtent {
  return {
    width: Math.max(1, Math.floor(extent.width / 2)),
    height: Math.max(1, Math.floor(extent.height / 2)),
  };
}

/** Derive the pyramid descriptor for a full-resolution view extent. */
export function planViewDepthPyramid(extent: DepthPyramidExtent): DepthPyramidPlan {
  // Full-resolution depth already exists. Store only its reduced hierarchy.
  return buildDepthPyramidPlan(halfExtent(extent));
}

/** UE screen HZB rounds each viewport axis up independently before halving. */
export function planPaddedViewDepthPyramid(extent: DepthPyramidExtent): DepthPyramidPlan {
  const mip0 = (size: number) => 2 ** Math.max(0, Math.ceil(Math.log2(size)) - 1);
  return buildDepthPyramidPlan({ width: mip0(extent.width), height: mip0(extent.height) });
}

/** Descriptor bytes of one view pyramid, derived from the same plan as allocation. */
export function estimateDepthPyramidMemory(extent: DepthPyramidExtent): number {
  return planViewDepthPyramid(extent).levels.reduce((sum, level) => {
    const bytes = sum + level.width * level.height * 4;
    if (!Number.isSafeInteger(bytes)) {
      throw new RangeError('depth pyramid descriptor byte count exceeds safe integer range');
    }
    return bytes;
  }, 0);
}

/**
 * Installs a shared per-view conservative `r32float` HZB depth pyramid onto
 * `KernelRenderGraph`, backed by `TransientTexturePool` aliasing and single-authority
 * `@forgeax/engine-shader` WGSL (`depth-pyramid-{sample,seed,reduce}.wgsl`).
 */
export function addDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  inputs: DepthPyramidGraphInputs,
): Result<KernelDepthPyramidGraphOutput, KernelError> {
  const opts: AddKernelDepthPyramidOptions = {
    label: inputs.label ?? (inputs.reduction === 'closest' ? 'hzb-closest' : 'hzb'),
    depth: inputs.depth,
    width: inputs.width,
    height: inputs.height,
    paddedView: inputs.paddedView ?? true,
    mipLevelLimit: inputs.mipLevelLimit,
    multisampled: inputs.multisampled,
    supportsCompute: inputs.execution !== 'fragment',
    shaders: inputs.shaders,
  };
  return addKernelDepthPyramidPasses(builder, opts);
}
