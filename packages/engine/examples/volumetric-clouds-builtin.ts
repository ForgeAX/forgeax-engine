import { EngineContent, SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS } from '@forgeax/engine/content';
import { Materials } from '@forgeax/engine/render';

// Direct built-in preset on a SceneAsset entity:
export const presetCloudLayer = {
  material: EngineContent.clouds.material,
  materialInstance: EngineContent.clouds.stratocumulus,
  bottomMeters: 1500,
  thicknessMeters: 1800,
  windOffsetMeters: [0, 0, 0] as const,
};

// Or author a custom parameter instance in a Pack without writing WGSL:
export const customCloudInstance = Materials.volume.cloudInstance({
  material: EngineContent.clouds.material,
  parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  overrides: { coverage: 0.58, extinctionPerMeter: 0.0055, anvilBias: 0.3, erosionStrength: 0.42 },
});
