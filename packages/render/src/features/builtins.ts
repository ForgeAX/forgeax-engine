import { CLOUD_LAYER_FEATURE_IDENTITY } from '../cloud/contracts';
import { createMode0CloudFeature } from '../cloud/reconstruction/feature';
import {
  createWaterAdvancedFeature,
  WATER_ADVANCED_FEATURE_IDENTITY,
} from '../water/advanced-feature';
import { createWaterFluidFeature, WATER_FLUID_FEATURE_IDENTITY } from '../water/fluid-feature';
import { createWaterGpuMeshFeature } from '../water/gpu-mesh-feature';
import { WATER_GPU_MESH_FEATURE } from '../water/gpu-mesh-source';
import {
  createWaterUnderwaterFeature,
  WATER_UNDERWATER_FEATURE_IDENTITY,
} from '../water/underwater-feature';
import { createWaterInfoFeature, WATER_INFO_FEATURE_IDENTITY } from '../water/water-info-feature';
import { CAMERA_POST_EFFECTS, createCameraPostEffects } from './camera-post-effects';
import {
  createEditorAssistanceFeature,
  EDITOR_ASSISTANCE_FEATURE_IDENTITY,
} from './editor-assistance/feature';
import { PLAN_CLOUD, PLAN_WATER, standardFeatureStages } from './graphics-projection';
import type { RenderFeature } from './types';

function standardWaterProducer<T>(feature: RenderFeature<T>): RenderFeature<unknown> {
  const producer = feature as RenderFeature<unknown>;
  standardFeatureStages.set(producer, PLAN_WATER);
  return producer;
}

/** The same fixed source roster is constructed in both execution realms. */
export function withBuiltinRenderFeatures(
  requested: readonly RenderFeature<unknown>[],
  recordCloudAdoption?: Parameters<typeof createMode0CloudFeature>[0],
): RenderFeature<unknown>[] {
  const features = [...requested];
  if (!features.some((feature) => feature.identity === CLOUD_LAYER_FEATURE_IDENTITY)) {
    const clouds = createMode0CloudFeature(recordCloudAdoption) as RenderFeature<unknown>;
    standardFeatureStages.set(clouds, PLAN_CLOUD);
    features.push(clouds);
  }
  let waterInfo = features.find((feature) => feature.identity === WATER_INFO_FEATURE_IDENTITY);
  if (waterInfo === undefined) {
    waterInfo = standardWaterProducer(createWaterInfoFeature());
    features.unshift(waterInfo);
  }
  if (!features.some((feature) => feature.identity === WATER_FLUID_FEATURE_IDENTITY))
    features.splice(
      features.indexOf(waterInfo) + 1,
      0,
      standardWaterProducer(createWaterFluidFeature({}, waterInfo)),
    );
  if (!features.some((feature) => feature.identity === WATER_ADVANCED_FEATURE_IDENTITY))
    features.splice(
      features.indexOf(waterInfo) + 1,
      0,
      standardWaterProducer(createWaterAdvancedFeature(waterInfo)),
    );
  if (!features.some((feature) => feature.identity === WATER_GPU_MESH_FEATURE))
    features.splice(
      features.indexOf(waterInfo) + 1,
      0,
      standardWaterProducer(createWaterGpuMeshFeature(waterInfo)),
    );
  if (!features.some((feature) => feature.identity === WATER_UNDERWATER_FEATURE_IDENTITY))
    features.push(standardWaterProducer(createWaterUnderwaterFeature()));
  if (!features.some((feature) => feature.identity === EDITOR_ASSISTANCE_FEATURE_IDENTITY))
    features.push(createEditorAssistanceFeature());
  if (!features.some((feature) => feature.identity === CAMERA_POST_EFFECTS))
    features.push(createCameraPostEffects());
  return features;
}
