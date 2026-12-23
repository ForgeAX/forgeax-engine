import './render/world-publication.js';

export {
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  WaterSceneCollisionReconcile,
  WaterSceneReconcile,
} from './contracts.js';
export { WATER_RENDER_WORLD_COMPONENTS } from './scene/components.js';
export {
  inspectWaterScene,
  type WaterSceneInspection,
  type WaterSceneInspectOptions,
  type WaterSceneIssue,
} from './scene/inspect-water-scene.js';
export {
  installWaterRenderWorld,
  registryWaterMaterialReference,
  WATER_SCENE_STATUS_RESOURCE,
  type WaterSceneDependencyFailure,
  type WaterScenePluginOptions,
  type WaterSceneStatus,
  waterScenePlugin,
} from './scene/water-scene-plugin.js';
