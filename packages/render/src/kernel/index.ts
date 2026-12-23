export type {
  CustomSurfaceModelProvider,
  CustomSurfaceModelResolveContext,
  CustomSurfaceParamSlot,
  CustomSurfaceResolution,
  EcsMeshSyncStats,
} from '@forgeax/engine-render-kernel';
export { resolveCanonicalVertexLayouts } from '@forgeax/engine-render-kernel';
export { buildKernelVerticesFromMeshAsset } from '../bridge/asset-bridge';
export { createEcsSceneSource, EcsSceneBridge as EcsSceneSource } from '../bridge/ecs-scene-bridge';
export { EcsEnvSync } from '../bridge/feature-syncers';
export {
  extractWorldToKernelFrame,
  extractWorldViewToKernel,
  type KernelObjectTint,
  kernelObjectTint,
  writePoseMatrixAt,
} from '../bridge/view-extract';
export { type AdaptedRenderFeatureRuntime, adaptRenderFeatureToKernel } from '../features/plan';
export {
  createKernelRenderHost,
  KernelRenderHost,
  type KernelRenderHostOptions,
  type KernelRenderWorldOptions,
} from './kernel-render-host';
export type {
  CreateKernelSurfaceSubsystem,
  CreateKernelWater,
  HostFeatureCapabilityFlags,
  KernelSurfaceSubmergedViewStatus,
  KernelSurfaceSubsystem,
  KernelSurfaceSubsystemFrame,
  KernelSurfaceSubsystemHost,
  KernelWater,
  KernelWaterFrame,
  KernelWaterHost,
} from './kernel-surface-subsystem';
