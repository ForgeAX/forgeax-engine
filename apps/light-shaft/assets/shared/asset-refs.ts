import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId, type PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';

export function guidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

export function assetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

export const PACKAGE_IDS = Object.freeze({
  engine: definePackageId('019fc210-1000-7000-8000-000000000000'),
  uiPlugin: definePackageId('019fc210-2000-7000-8000-000000000000'),
  build: definePackageId('019fc210-3000-7000-8000-000000000000'),
  scene: definePackageId('019fc210-4000-7000-8000-000000000000'),
  alpineTerrain: definePackageId('019fc210-5000-7000-8000-000000000000'),
  alpinePine: definePackageId('019fc210-6000-7000-8000-000000000000'),
  atriumArchitecture: definePackageId('019fc210-7000-7000-8000-000000000000'),
  atriumFloor: definePackageId('019fc210-8000-7000-8000-000000000000'),
  atriumTree: definePackageId('019fc210-9000-7000-8000-000000000000'),
});

export const PLUGIN_KEYS = Object.freeze({
  engineRoot: 'plugin/engine',
  frontendRoot: 'plugin/host',
  buildRoot: 'plugin/build',
});
export const PLUGIN_REFS = Object.freeze({
  engineRoot: assetGuid(PACKAGE_IDS.engine, PLUGIN_KEYS.engineRoot),
  frontendRoot: assetGuid(PACKAGE_IDS.uiPlugin, PLUGIN_KEYS.frontendRoot),
  buildRoot: assetGuid(PACKAGE_IDS.build, PLUGIN_KEYS.buildRoot),
});
const hud = assetGuid(PACKAGE_IDS.uiPlugin, 'ui/hud');
export const UI_REFS = Object.freeze({
  host: PLUGIN_REFS.frontendRoot,
  hud,
  hudGuidText: guidText(hud),
});
export const SCENE_KEYS = Object.freeze({ alpine: 'scene/alpine', atrium: 'scene/atrium' });
export const SCENE_REFS = Object.freeze({
  alpine: assetGuid(PACKAGE_IDS.scene, SCENE_KEYS.alpine),
  atrium: assetGuid(PACKAGE_IDS.scene, SCENE_KEYS.atrium),
});

export const ALPINE_REFS = Object.freeze({
  ridge: assetGuid(PACKAGE_IDS.alpineTerrain, 'mesh/ridge'),
  peaks: assetGuid(PACKAGE_IDS.alpineTerrain, 'mesh/peaks'),
  range: assetGuid(PACKAGE_IDS.alpineTerrain, 'mesh/range'),
  skirt: assetGuid(PACKAGE_IDS.alpineTerrain, 'mesh/skirt'),
  pines: ['a', 'b', 'c'].map((id) => assetGuid(PACKAGE_IDS.alpinePine, 'mesh/pine/' + id)),
});
export const ATRIUM_REFS = Object.freeze({
  hall: assetGuid(PACKAGE_IDS.atriumArchitecture, 'mesh/hall'),
  city: assetGuid(PACKAGE_IDS.atriumArchitecture, 'mesh/city'),
  floor: assetGuid(PACKAGE_IDS.atriumFloor, 'mesh/floor'),
  planter: assetGuid(PACKAGE_IDS.atriumFloor, 'mesh/planter'),
  stones: assetGuid(PACKAGE_IDS.atriumFloor, 'mesh/stones'),
  leaf: assetGuid(PACKAGE_IDS.atriumFloor, 'mesh/leaf'),
  flowers: assetGuid(PACKAGE_IDS.atriumFloor, 'mesh/flowers'),
  tree: assetGuid(PACKAGE_IDS.atriumTree, 'mesh/tree'),
});
