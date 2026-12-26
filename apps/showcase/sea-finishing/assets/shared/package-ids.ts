import { definePackageId } from '@forgeax/engine/pack/source';

export const PACKAGE_IDS = {
  game: definePackageId('019fb7ce-1200-7000-8000-000000000000'),
  geometry: definePackageId('019fb7ce-1260-7000-8000-000000000000'),
  materials: definePackageId('019fb7ce-1265-7000-8000-000000000000'),
  water: definePackageId('019fb7ce-1266-7000-8000-000000000000'),
  sceneData: definePackageId('019fb7ce-1210-7000-8000-000000000000'),
  world: definePackageId('019fb7ce-1220-7000-8000-000000000000'),
  fp: definePackageId('019fb7ce-1230-7000-8000-000000000000'),
  sky: definePackageId('019fb7ce-1240-7000-8000-000000000000'),
  ui: definePackageId('019fb7ce-1250-7000-8000-000000000000'),
} as const;
