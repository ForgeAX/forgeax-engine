import {
  type AddKernelDeferredSsaoOptions,
  type AddKernelForwardSsaoOptions,
  addKernelDeferredSsaoPasses,
  addKernelForwardSsaoPasses,
  type KernelError,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';
import type { DepthPyramidExtent } from '../depth-pyramid/plan.js';

export function reducedExtent(size: DepthPyramidExtent, level: number): DepthPyramidExtent {
  const scale = 2 ** level;
  return { width: Math.ceil(size.width / scale), height: Math.ceil(size.height / scale) };
}

/**
 * Installs Deferred HDRP Screen SSAO (`setup` -> `coarse` -> `full-normal-upsample`)
 * consuming GBuffer `normalPacked`, `mainDepth`, and the shared per-view HZB on `KernelRenderGraph`.
 */
export function addStandardScreenSsao(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsaoOptions,
): Result<void, KernelError> {
  return addKernelDeferredSsaoPasses(builder, options);
}

/**
 * Installs Forward HDRP SSAO (`#3498` half-res `rgba8unorm` visibility + octahedral normal ->
 * `r8unorm` 5x5 bilateral blur -> opaque ambient modulation) on `KernelRenderGraph`.
 */
export function addStandardForwardScreenSsao(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelForwardSsaoOptions,
): Result<void, KernelError> {
  return addKernelForwardSsaoPasses(builder, options);
}
