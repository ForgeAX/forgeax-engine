import type { MaterialValue } from '@forgeax/engine/types';
import type { WaterMaterialKind } from '@forgeax/engine/water';

export const CLEAR_WATER_MATERIAL_KEYS = [
  'river',
  'lake',
  'ocean',
  'custom',
  'river-to-lake-transition',
  'river-to-ocean-transition',
  'far-mesh',
] as const satisfies readonly WaterMaterialKind[];

export const CLEAR_WATER_VALUES = {
  waterRoughness: 0.045,
  waterSpecular: 0.25,
} satisfies Readonly<Record<string, MaterialValue>>;
