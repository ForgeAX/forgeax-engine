import type { WaterAdvancedSimulationSource } from '@forgeax/engine/types';
import { COAST_FOAM_DECAY_PER_SECOND, COAST_SHIP_ROUTE } from '../src/identity';

export const coastLocalWaterRecipe = {
  kind: 'water-simulation-recipe',
  system: 'water-advanced',
  configurationVersion: 1,
  enabledFeatures: ['oceanPatch'],
  materialGuids: [],
  textureGuids: [],
  oceanPatchConfig: {
    algorithm: 'mode-projected-gravity/1',
    fftResolution: 512,
    domainLengthM: 256,
    centerXZ: COAST_SHIP_ROUTE.centerXZ,
    baseHeightM: 0,
    referenceDepthM: 16,
    gravityMPerSec2: 9.81,
    sourceSlabBoundariesM: Array.from({ length: 17 }, (_, index) => -16 * (1 - index / 16) ** 3),
    collisions: {
      kind: 'distance-field',
      collisionGroups: 0xffffffff,
      maxElements: 100,
      fieldStepM: 0.1,
      maximumFieldSamplesPerColumn: 128,
    },
    maximumIntervalSeconds: 2,
    entryWaveMultiplier: 1,
    surfaceTransportMultiplier: 1,
    waveDampingPerSecond: 0.45,
    boundary: { kind: 'absorbing', widthM: 32, dampingPerSecond: 1.5 },
    foam: {
      slopeThreshold: 0.015,
      emissionPerSecond: 3,
      decayPerSecond: COAST_FOAM_DECAY_PER_SECOND,
    },
    normalRtFormat: 'rgba16float',
    gridMesh: null,
  },
} as const satisfies WaterAdvancedSimulationSource & { kind: 'water-simulation-recipe' };

export const coastLocalWaterEditedRecipe = {
  ...coastLocalWaterRecipe,
  oceanPatchConfig: { ...coastLocalWaterRecipe.oceanPatchConfig, baseHeightM: 0.08 },
} as const satisfies WaterAdvancedSimulationSource & { kind: 'water-simulation-recipe' };
