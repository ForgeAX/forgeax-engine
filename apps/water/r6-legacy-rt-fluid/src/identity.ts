import { PackageId } from '@forgeax/engine/pack/guid';
import type { WaterAdvancedSimulationSource } from '@forgeax/engine/types';

const packageId = PackageId.parse('f04e8f4a-16b4-4a61-a611-114016aaf006');
if (!packageId.ok) throw new Error('Water R6 packageId is invalid');
export const WATER_R6_PACKAGE = packageId.value;
export const BASINS = ['ripple', 'shallow'] as const;
export type Basin = (typeof BASINS)[number];
export const BASIN_CENTERS = { ripple: -14, shallow: 14 } as const;

/** UE 5.8 WaterAdvanced shallow-water simulation recipe (migrated from retired V2 7-RT recipe). */
export function fluidRecipe(
  _mode?: Basin,
  _resolution = 128,
  _foamEnabled = true,
  _terrainMode?: 'water-info' | 'constant-depth',
  _waveFoam = { resolution: 128, gridExtentM: 24 },
  _wavePreset: 'calm' | 'crests' = 'calm',
): WaterAdvancedSimulationSource & { readonly kind: 'water-simulation-recipe' } {
  return {
    kind: 'water-simulation-recipe',
    system: 'water-advanced',
    configurationVersion: 1,
    enabledFeatures: [],
    materialGuids: [],
    textureGuids: [],
  };
}
