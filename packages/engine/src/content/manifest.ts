import { AssetGuid } from '@forgeax/engine-pack/guid';
import { CONTENT_CLOUD_PRESET_NAMES, type ContentCloudPresetName } from './clouds.js';
import {
  CONTENT_MESH_NAMES,
  CONTENT_PACKAGE_IDS,
  CONTENT_SOUND_NAMES,
  CONTENT_SOURCE_KEYS,
  type ContentMeshName,
  type ContentSoundName,
  contentGuid,
} from './ids.js';

/** The forge.json `assetLibraries` specifier that mounts the base content library. */
export const ENGINE_CONTENT_LIBRARY = '@forgeax/engine/content';

/** Relative Pack sources for the base Engine Content library (zero water dependency). */
export const BASE_CONTENT_ASSET_PACKS = Object.freeze([
  'checker.pack.ts',
  'clouds.pack.ts',
  'materials.pack.ts',
  'meshes.pack.ts',
  'sounds.pack.ts',
] as const);

/** Relative Pack sources for the optional Water content library (`@forgeax/engine-water/content`). */
export const WATER_CONTENT_ASSET_PACKS = Object.freeze([
  'water/impulse-noise.pack.ts',
  'water/materials.pack.ts',
  'water/surface-textures.pack.ts',
] as const);

/**
 * Single distribution manifest describing how local, npm-installed, and offline SDK
 * deliveries resolve base content assets alongside optional domain asset selections.
 */
export const ENGINE_CONTENT_MANIFEST = Object.freeze({
  library: ENGINE_CONTENT_LIBRARY,
  assetRoot: 'content/assets',
  basePacks: BASE_CONTENT_ASSET_PACKS,
  optionalDomains: Object.freeze({
    water: Object.freeze({
      owner: '@forgeax/engine-water/content',
      packs: WATER_CONTENT_ASSET_PACKS,
    }),
  }),
} as const);

function text(
  packageId: (typeof CONTENT_PACKAGE_IDS)[keyof typeof CONTENT_PACKAGE_IDS],
  key: string,
) {
  return AssetGuid.format(contentGuid(packageId, key));
}

/**
 * Stable GUID strings of all 36 base Engine Content Pack outputs (10 meshes, 1 checker texture,
 * 1 checker sampler, 1 default material, 10 sounds, 1 built-in four-texture volumetric cloud
 * Volume master material, 2 procedural GPU texture generators, 6 GPU cloud textures, and
 * 4 cloud preset instances). Evaluates with zero `@forgeax/engine-water` imports or top-level
 * initialization.
 */
export const EngineBaseContent = Object.freeze({
  meshes: Object.freeze(
    Object.fromEntries(
      CONTENT_MESH_NAMES.map((name) => [
        name,
        text(CONTENT_PACKAGE_IDS.meshes, CONTENT_SOURCE_KEYS.mesh(name)),
      ]),
    ) as Record<ContentMeshName, string>,
  ),
  textures: Object.freeze({
    checker: text(CONTENT_PACKAGE_IDS.textures, CONTENT_SOURCE_KEYS.checkerTexture),
  }),
  samplers: Object.freeze({
    checker: text(CONTENT_PACKAGE_IDS.textures, CONTENT_SOURCE_KEYS.checkerSampler),
  }),
  materials: Object.freeze({
    default: text(CONTENT_PACKAGE_IDS.materials, CONTENT_SOURCE_KEYS.defaultMaterial),
  }),
  /** Audio clips for `createSoundCuePlayer`; load them with kind `'audio'`. */
  sounds: Object.freeze(
    Object.fromEntries(
      CONTENT_SOUND_NAMES.map((name) => [
        name,
        text(CONTENT_PACKAGE_IDS.sounds, CONTENT_SOURCE_KEYS.sound(name)),
      ]),
    ) as Record<ContentSoundName, string>,
  ),
  /**
   * Built-in four-texture procedural Volume cloud master material, its GPU texture generators
   * and generated texture outputs, and preset instances for `VolumetricCloudLayer`.
   */
  clouds: Object.freeze({
    material: text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudMaterial),
    generators: Object.freeze({
      base: text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudGenerator),
      cirrus: text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudCirrusGenerator),
    }),
    textures: Object.freeze({
      layoutPattern: text(
        CONTENT_PACKAGE_IDS.clouds,
        CONTENT_SOURCE_KEYS.cloudTexture('layout-pattern'),
      ),
      layoutMask: text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudTexture('layout-mask')),
      heightProfile: text(
        CONTENT_PACKAGE_IDS.clouds,
        CONTENT_SOURCE_KEYS.cloudTexture('height-profile'),
      ),
      bodyNoise: text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudTexture('body-noise')),
      layoutCirrus: text(
        CONTENT_PACKAGE_IDS.clouds,
        CONTENT_SOURCE_KEYS.cloudCirrusTexture('layout-cirrus'),
      ),
      profileCirrus: text(
        CONTENT_PACKAGE_IDS.clouds,
        CONTENT_SOURCE_KEYS.cloudCirrusTexture('profile-cirrus'),
      ),
    }),
    ...(Object.fromEntries(
      CONTENT_CLOUD_PRESET_NAMES.map((name) => [
        name,
        text(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudPreset(name)),
      ]),
    ) as Record<ContentCloudPresetName, string>),
  }),
});

export type EngineBaseContentCatalog = typeof EngineBaseContent;

/** Explicitly compose the base Engine Content catalog with an optional Water content catalog. */
export function composeEngineContent<TWater>(
  water: TWater,
): Readonly<EngineBaseContentCatalog & { readonly water: TWater }> {
  return Object.freeze({ ...EngineBaseContent, water });
}
