import {
  WATER_CONTENT_MATERIAL_NAMES,
  WATER_CONTENT_PACKAGE_IDS,
  WATER_CONTENT_SOURCE_KEYS,
  WATER_CONTENT_TEXTURE_NAMES,
  WaterContent,
  type WaterContentMaterialName,
  type WaterContentTextureName,
  waterContentGuid,
  waterContentMaterialGuid,
  waterContentSamplerGuid,
  waterContentTextureGuid,
} from '@forgeax/engine-water/content';
import { CONTENT_PACKAGE_IDS, CONTENT_SOURCE_KEYS } from './ids.js';
import { composeEngineContent } from './manifest.js';

export * from './ids.js';
export * from './manifest.js';
export {
  WATER_CONTENT_MATERIAL_NAMES,
  WATER_CONTENT_PACKAGE_IDS,
  WATER_CONTENT_SOURCE_KEYS,
  WATER_CONTENT_TEXTURE_NAMES,
  WaterContent,
  type WaterContentMaterialName,
  type WaterContentTextureName,
  waterContentGuid,
  waterContentMaterialGuid,
  waterContentSamplerGuid,
  waterContentTextureGuid,
};

/** Full package ID table combining the base namespaces and the Water namespaces. */
export const FULL_CONTENT_PACKAGE_IDS = Object.freeze({
  ...CONTENT_PACKAGE_IDS,
  ...WATER_CONTENT_PACKAGE_IDS,
});

/** Full source-key table combining base and Water content keys. */
export const FULL_CONTENT_SOURCE_KEYS = Object.freeze({
  ...CONTENT_SOURCE_KEYS,
  waterMaterial: WATER_CONTENT_SOURCE_KEYS.material,
  waterTexture: WATER_CONTENT_SOURCE_KEYS.texture,
  waterSampler: WATER_CONTENT_SOURCE_KEYS.sampler,
});

/** Explicit full-selection content catalog (base Engine Content + complete Water GUID set). */
export const FullEngineContent = composeEngineContent(WaterContent);
