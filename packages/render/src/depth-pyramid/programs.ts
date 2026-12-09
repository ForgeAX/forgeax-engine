import {
  createKernelDepthPyramidShaders,
  type KernelAssetApi,
  type KernelDepthPyramidShaders,
  type KernelError,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
} from '@forgeax/engine-shader';

export {
  DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
};

/**
 * Registers the shared per-view HZB depth pyramid compute and portable fragment
 * shader programs on `KernelAssetApi`, consuming `@forgeax/engine-shader` as the
 * single WGSL authority.
 */
export function createDepthPyramidShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
): Result<KernelDepthPyramidShaders, KernelError> {
  return createKernelDepthPyramidShaders(assets, supportsCompute);
}
