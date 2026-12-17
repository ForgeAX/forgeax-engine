// @forgeax/engine-render-kernel public entrypoint.

export * from './command-stream.js';
export * from './contract.js';
export * from './dynamic-texture.js';
export * from './errors.js';
export * from './gpu-driven-batch.js';
export * from './graph/builder.js';
export { KernelGraphCache, type KernelGraphCacheStats } from './graph/cache.js';
export {
  CompiledKernelGraph,
  type KernelGraphExecuteOptions,
  SURFACE_SWAPCHAIN_TARGET,
} from './graph/compiled.js';
export {
  type TemporalHistoryDesc,
  TemporalHistoryPool,
  type TemporalHistorySlot,
} from './graph/temporal-history.js';
export type * from './graph/types.js';
export * from './handles.js';
export {
  type EnsureKernelModuleReadyOptions,
  ensureKernelModuleReady,
} from './kernel-module.js';
export * from './native-slab.js';
export * from './pipeline/bloom-kernels.js';
export * from './pipeline/cluster-lighting.js';
export * from './pipeline/csm-math.js';
export * from './pipeline/deferred-visible-surface.js';
export * from './pipeline/depth-pyramid.js';
export { linearizeReverseZDepth } from './pipeline/depth-pyramid.js';
export {
  computeEnvPmremMipCount,
  float32ToHalf,
  halfToFloat32,
  type PrefilteredEnvCubemapResult,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
} from './pipeline/env-pmrem.js';
export * from './pipeline/features/atmosphere-sky-feature.js';
export * from './pipeline/features/auto-exposure-feature.js';
export * from './pipeline/features/baked-field-feature.js';
export * from './pipeline/features/camera-post-effects-feature.js';
export * from './pipeline/features/capsule-shadow-feature.js';
export * from './pipeline/features/debug-draw-feature.js';
export * from './pipeline/features/depth-of-field-feature.js';
export * from './pipeline/features/depth-pyramid-feature.js';
export * from './pipeline/features/editor-assistance-feature.js';
export * from './pipeline/features/froxel-volumetric-fog-feature.js';
export * from './pipeline/features/gtao-feature.js';
export * from './pipeline/features/light-shafts-feature.js';
export * from './pipeline/features/lumen-hwrt-feature.js';
export * from './pipeline/features/morph-geometry-feature.js';
export * from './pipeline/features/occlusion-cull-feature.js';
export * from './pipeline/features/oit-composite-feature.js';
export * from './pipeline/features/outline-feature.js';
export * from './pipeline/features/planar-reflection-feature.js';
export * from './pipeline/features/points-lines-feature.js';
export * from './pipeline/features/projected-decal-feature.js';
export * from './pipeline/features/scene-velocity-feature.js';
export * from './pipeline/features/smaa-feature.js';
export * from './pipeline/features/smaa-lut.js';
export * from './pipeline/features/ssgi-feature.js';
export * from './pipeline/features/ssgi-shaders.js';
export * from './pipeline/features/stereo-composite-feature.js';
export * from './pipeline/features/subsurface-scatter-feature.js';
export * from './pipeline/features/taa-feature.js';
export * from './pipeline/features/tsr-feature.js';
export * from './pipeline/features/vfx-feature.js';
export * from './pipeline/features/water-advanced-feature.js';
export * from './pipeline/forward-screen-shadow.js';
export * from './pipeline/hdrp-ao.js';
export * from './pipeline/hzb-ssr.js';
export {
  computeInterleavedBounds,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
  kernelMat4PerspectiveStandard,
  packKernelMeshChannels,
  packKernelMeshVertices,
  packKernelSkinnedMeshChannels,
  packViewUnprojectParams,
} from './pipeline/math.js';
export {
  KernelSceneSource,
  type KernelSceneSourceCommitOptions,
  type KernelSceneSourceIncrementalInput,
  type KernelSceneSourceSyncMeta,
} from './pipeline/scene-source.js';
export {
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type Kernel4BglCustomShadowCasterOptions,
  type Kernel4BglCustomSurfaceOptions,
  type Kernel4BglCustomVarying,
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
  WGSL_KERNEL_BLOOM_BLUR_H,
  WGSL_KERNEL_BLOOM_BLUR_V,
  WGSL_KERNEL_BLOOM_EXTRACT_H,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_TONEMAP_OUTPUT,
  WGSL_KERNEL_UI_LAYER_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
  WGSL_KERNEL_UNIFORM_PBR,
} from './pipeline/shaders.js';
export * from './pipeline/shadow-cache.js';
export {
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KernelViewUniform,
  kernelLightWalkOpen,
} from './pipeline/shared-shaders.js';
export * from './pipeline/standard-graph.js';
export * from './pipeline/standard-material-contract.js';
export * from './pipeline/standard-material-shader.js';
export { KernelStandardSceneRenderer } from './pipeline/standard-renderer.js';
export { needsForwardInDeferred } from './pipeline/standard-renderer-passes.js';
export type * from './pipeline/types.js';
export * from './pso-key.js';
export * from './rhi-capabilities/index.js';
export * from './scene-delta.js';
export {
  KERNEL_TRANSFORM_SLAB_CHUNK_SLOTS,
  KernelSceneMatrixPages,
  type KernelSceneMatrixSlot,
  KernelTransformSlab,
  type KernelTransformSlabSlot,
} from './scene-objects.js';
export * from './srp/index.js';
export * from './surface-contract.js';
export {
  decodeKernelJournal,
  isKernelJournal,
  type KernelJournal,
  reexecuteKernelJournal,
} from './wasm-wgpu-journal.js';
export * from './wasm-wgpu-kernel.js';
