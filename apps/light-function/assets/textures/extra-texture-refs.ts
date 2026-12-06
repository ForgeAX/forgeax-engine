import { assetGuid, PACKAGE_IDS } from '../shared/asset-refs.ts';

/**
 * Additional procedural GPU texture outputs owned by `assets/textures/textures.pack.ts`
 * and consumed internally by `assets/materials/materials.pack.ts` for Zone A/B/C hero surfaces.
 */
export const EXTRA_TEXTURE_GENERATOR_NAMES = Object.freeze({
  gardenRock: 'garden-rock',
  terracottaCeramic: 'terracotta-ceramic',
  frostedGlass: 'frosted-glass',
  jadeVeins: 'jade-veins',
} as const);

export const EXTRA_TEXTURE_KEYS = Object.freeze({
  gardenRockAlbedo: 'gpu-texture/garden-rock/albedo',
  gardenRockNormal: 'gpu-texture/garden-rock/normal',
  gardenRockOrm: 'gpu-texture/garden-rock/orm',

  terracottaCeramicAlbedo: 'gpu-texture/terracotta-ceramic/albedo',
  terracottaCeramicNormal: 'gpu-texture/terracotta-ceramic/normal',
  terracottaCeramicOrm: 'gpu-texture/terracotta-ceramic/orm',

  frostedGlassNormal: 'gpu-texture/frosted-glass/normal',

  jadeVeinsAlbedo: 'gpu-texture/jade-veins/albedo',
  jadeVeinsNormal: 'gpu-texture/jade-veins/normal',
} as const);

export const EXTRA_TEXTURE_REFS = Object.freeze({
  gardenRockAlbedo: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.gardenRockAlbedo),
  gardenRockNormal: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.gardenRockNormal),
  gardenRockOrm: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.gardenRockOrm),

  terracottaCeramicAlbedo: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.terracottaCeramicAlbedo),
  terracottaCeramicNormal: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.terracottaCeramicNormal),
  terracottaCeramicOrm: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.terracottaCeramicOrm),

  frostedGlassNormal: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.frostedGlassNormal),

  jadeVeinsAlbedo: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.jadeVeinsAlbedo),
  jadeVeinsNormal: assetGuid(PACKAGE_IDS.textures, EXTRA_TEXTURE_KEYS.jadeVeinsNormal),
});
