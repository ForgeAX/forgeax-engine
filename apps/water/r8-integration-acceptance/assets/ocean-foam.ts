import type { WaterAdvancedSimulationSource } from '@forgeax/engine/types';

export function oceanFoamRecipe(): WaterAdvancedSimulationSource & {
  kind: 'water-simulation-recipe';
} {
  return {
    kind: 'water-simulation-recipe',
    system: 'water-advanced',
    configurationVersion: 1,
    enabledFeatures: [],
    materialGuids: [],
    textureGuids: [],
  };
}
