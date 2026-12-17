// The water Scene plugin: the ECS systems that keep a World's `WaterSystem` current with its
// authored water rows, and the gameplay systems (collision, buoyancy, contact probes) of the
// World that owns them. The library entry (`@forgeax/engine-water`) has no ECS plugin, so
// cookers and tools load it without the Scene plugin's dependencies.
export {
  acceptWaterSceneZoneGround,
  installWaterRenderWorld,
  invalidateWaterSceneZoneGround,
  publishWaterRiverBake,
  registryWaterMaterialReference,
  WATER_SCENE_STATUS_RESOURCE,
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
} from './scene/water-scene-plugin.js';
export {
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  WaterContactProbes,
  WaterSceneReconcile,
} from './scene/water-system-order.js';
