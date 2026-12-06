export { quat } from '@forgeax/engine-math';
export { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
export {
  type LimitExceededDetail,
  type RhiAssetNotRegisteredDetail,
  RhiError,
  type RhiErrorCode,
  type RhiErrorDetail,
  type RhiShaderCompileDetail,
  type RhiWebgpuRuntimeCause,
  type RhiWebgpuRuntimeDetail,
} from '@forgeax/engine-rhi';
export { acquireCanvasContext } from '@forgeax/engine-rhi-webgpu';
export {
  AssetError,
  type AssetErrorCode,
  type Handle,
  MATERIAL_PARAM_TYPES,
  type MaterialAsset,
  type MaterialPass,
  type ParamSchemaEntry,
  type RenderQueue,
  type SamplerAsset,
  type TextureAsset,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
export { defaultAssetDecoderContributions } from './asset-contributions';
export * from './collect-scene-asset';
export {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
  type KernelCompatDebugDrawHost,
  type KernelCompatFeatureHost,
  type KernelCompatRendererHost,
  type KernelCompatViewportHitPicker,
} from './createKernelCompatRenderer';
export {
  type CreateKernelRendererOptions,
  createKernelRenderer,
  type KernelRuntimeRenderer,
} from './createKernelRenderer';
export { createRenderer } from './createRenderer';
export { createDevImportTransport } from './dev-import-transport';
export { SpriteAnimationInvalidError } from './errors/sprite-animation';
export { spriteAnimationTickSystem } from './systems/sprite-animation-tick';
export { WATER_BUOYANCY_RESOURCE, type WaterBuoyancyState } from './water-buoyancy';
export { WATER_VISUAL_CONTACTS_RESOURCE } from './water-contact-probes';
export {
  acceptWaterSceneZoneGround,
  invalidateWaterSceneZoneGround,
  publishWaterRiverBake,
  registryWaterMaterialReference,
  WATER_SCENE_STATUS_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  type WaterSceneDependencyFailure,
  type WaterSceneRiverBakeNormalTexture,
  type WaterSceneStatus,
  type WaterSceneWaterInfoGeometry,
  type WaterSceneWaterInfoMesh,
  waterSceneBuildMeshView,
  waterSceneBuildMeshViews,
  waterSceneMeshView,
  waterScenePlugin,
  waterSceneRiverBakeNormalTexture,
  waterSceneSnapshot,
  waterSceneWaterInfoGeometry,
  waterSceneWaterSurfaceSource,
  waterSceneZoneGround,
  waterSceneZoneSnapshot,
} from './water-scene-plugin';
export {
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  WaterContactProbes,
  WaterSceneReconcile,
} from './water-system-order';
