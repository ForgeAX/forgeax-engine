// Identity and recipe of the cooked water pack the execution-tier test authors from.

import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { WaterSimulationRecipeSource } from '@forgeax/engine-types';

export const waterTiersPackage = definePackageId('019a0000-0000-7000-8000-000000000722');
export const waterTiersGuid = (key: string) =>
  AssetGuid.format(AssetGuid.derive(waterTiersPackage, key));

/** A UE 5.8 WaterAdvanced ocean-patch simulation recipe fixture. */
export function waterTiersRecipe(): WaterSimulationRecipeSource {
  const phaseGuid = waterTiersGuid('texture/ocean-phase');
  return {
    kind: 'water-simulation-recipe',
    system: 'water-advanced',
    configurationVersion: 1,
    enabledFeatures: ['oceanPatch'],
    oceanPatchConfig: {
      algorithm: 'ocean-spectrum-fft/2',
      noiseTextureGuid: phaseGuid,
      fftResolution: 64,
      domainLengthM: 2.5,
      normalDomainSizeM: 1.5,
      gravityMPerSec2: 9.8,
      phillipsAmplitude: 3.0,
      windAngleDegrees: 180,
      windSpeedMPerSec: 0.55,
      windAlignment: 1,
      timeScale: 2.5,
      slosh: 0,
      chopHack: 0,
      twiddle: 'positive',
      normalization: 'none',
      normalRtFormat: 'rgba16float',
      gridMesh: null,
    },
    materialGuids: [],
    textureGuids: [phaseGuid],
  };
}
