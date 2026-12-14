import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';

/** Formats a branded AssetGuid into its canonical 36-char RFC 4122 UUID string. */
export function guidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

/** Derives a deterministic UUIDv5 AssetGuid from a Pack namespace and sourceKey. */
export function assetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

/**
 * Render layer bit assigned exclusively to the 2 cm shallow water sheet (`Y = 0.02 m`).
 * Excluded from `PlanarReflection.captureCullMask` to prevent recursive water mirror artifacts.
 */
export const WATER_LAYER_BIT = 1 << 8;

/** Bitmask passed to `PlanarReflection.captureCullMask` so the mirror pass culls the water layer. */
export const WATER_CAPTURE_CULL_MASK = (0xffffffff ^ WATER_LAYER_BIT) >>> 0;

/**
 * Render layer bit assigned to low-profile floor props (rubble, broken pews, low balustrades,
 * small loose candles, south rear walls) excluded from the planar reflection capture to keep
 * mirror draw counts lean at 60 FPS while remaining fully visible in the display camera.
 */
export const PLANAR_DECOR_LAYER_BIT = 1 << 9;

/** Planar reflection capture mask excluding both the shallow water sheet and low-profile decor. */
export const PLANAR_CAPTURE_CULL_MASK = (WATER_CAPTURE_CULL_MASK ^ PLANAR_DECOR_LAYER_BIT) >>> 0;

/** Named architectural visibility tags enabling single-scene cutaway views (`02_overhead`, `04_cutaway`). */
export const ARCH_CORE_TAG = 'arch-core' as const;
export const CUTAWAY_ROOF_TAG = 'cutaway-roof' as const;
export const CUTAWAY_EAST_UPPER_TAG = 'cutaway-east-upper' as const;

export type CutawayGroupTag =
  | typeof ARCH_CORE_TAG
  | typeof CUTAWAY_ROOF_TAG
  | typeof CUTAWAY_EAST_UPPER_TAG;

/**
 * Frozen Pack namespaces (RFC 9562 UUIDv7) for all Astral Clocktower packs.
 * Every `.pack.ts` file MUST pass its matching entry here as `packageId`.
 * Strictly zero VolumetricCloudLayer packages in this phase.
 */
export const PACKAGE_IDS = Object.freeze({
  materials: definePackageId('019d8b00-0100-7000-8000-000000000000'),
  meshFocal: definePackageId('019d8b00-0200-7000-8000-000000000000'),
  meshArch: definePackageId('019d8b00-0300-7000-8000-000000000000'),
  meshProps: definePackageId('019d8b00-0400-7000-8000-000000000000'),
  lightFunction: definePackageId('019d8b00-0500-7000-8000-000000000000'),
  skyOvercast: definePackageId('019d8b00-0600-7000-8000-000000000000'),
  atmosphere: definePackageId('019d8b00-0700-7000-8000-000000000000'),
  shallowWater: definePackageId('019d8b00-0800-7000-8000-000000000000'),
  viewer: definePackageId('019d8b00-0900-7000-8000-000000000000'),
  scene: definePackageId('019d8b00-0a00-7000-8000-000000000000'),
  world: definePackageId('019d8b00-0b00-7000-8000-000000000000'),
  game: definePackageId('019d8b00-0c00-7000-8000-000000000000'),
  postProcess: definePackageId('019d8b00-0d00-7000-8000-000000000000'),
});

export type PackageKey = keyof typeof PACKAGE_IDS;

/** Canonical material slot names shared between mesh packs and SceneAsset overrides. */
export const MATERIAL_SLOTS = Object.freeze({
  stoneFloor: 'stone-floor',
  stoneFloorDry: 'stone-floor-dry',
  archStone: 'arch-stone',
  archStoneTrim: 'arch-stone-trim',
  agedBronze: 'aged-bronze',
  darkIron: 'dark-iron',
  carvedWood: 'carved-wood',
  crimsonVelvet: 'crimson-velvet',
  crimsonBanner: 'crimson-banner',
  glassRed: 'glass-red',
  glassBlue: 'glass-blue',
  glassAmber: 'glass-amber',
  glassViolet: 'glass-violet',
  glassLancet: 'glass-lancet',
  roseKaleidoscopeGlass: 'rose-kaleidoscope-glass',
  candleWax: 'candle-wax',
  candleFlame: 'candle-flame',
  shallowWater: 'shallow-water',
  godRay: 'god-ray',
} as const);

export type MaterialSlotName = (typeof MATERIAL_SLOTS)[keyof typeof MATERIAL_SLOTS];

/** WGSL module names exposed by assets/shaders/**\/*.wgsl. */
export const SHADER_MODULES = Object.freeze({
  // assets/shaders/pbr/*.wgsl
  stoneFloor: 'clocktower::stone_floor',
  archStone: 'clocktower::arch_stone',
  archStoneTrim: 'clocktower::arch_stone_trim',
  agedMetal: 'clocktower::aged_metal',
  carvedWood: 'clocktower::carved_wood',
  crimsonFabric: 'clocktower::crimson_fabric',
  stainedGlass: 'clocktower::stained_glass',
  roseKaleidoscope: 'clocktower::rose_kaleidoscope',
  candle: 'clocktower::candle',
  // assets/shaders/lf/*.wgsl
  roseWindowLf: 'clocktower::rose_window_lf',
  sideLancetLf: 'clocktower::side_lancet_lf',
  // assets/shaders/water/water-ripple.wgsl
  waterRipple: 'clocktower::water_ripple',
} as const);

export type ShaderModuleKey = keyof typeof SHADER_MODULES;

/** Frozen procedural MeshAsset GUIDs across focal landmarks, architecture, props, water, and atmosphere. */
export const MESH_GUIDS = Object.freeze({
  // assets/meshes/focal-landmarks.pack.ts — 05 Clockwork (7 pieces)
  clockFrame: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-frame'),
  clockHourHand: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-hour-hand'),
  clockMinuteHand: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-minute-hand'),
  clockInnerRing: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-inner-ring'),
  clockGearLarge: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-gear-large'),
  clockGearMid: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-gear-mid'),
  clockGearSmall: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/clock-gear-small'),

  // 06 Shattered Rose Window: tracery, four legacy glass meshes, and the V2 glass mesh
  roseWindowTracery: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/rose-window-tracery'),
  roseWindowGlassRed: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/rose-window-glass-red'),
  roseWindowGlassBlue: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/rose-window-glass-blue'),
  roseWindowGlassAmber: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/rose-window-glass-amber'),
  roseWindowGlassViolet: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/rose-window-glass-violet'),
  roseWindowGlassKaleidoscope: assetGuid(
    PACKAGE_IDS.meshFocal,
    'mesh/rose-window-glass-kaleidoscope',
  ),

  // assets/meshes/focal-landmarks.pack.ts — 07 Revised Altar Dais (3 pieces)
  altarDais: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/altar-dais'),
  altarBalustradeSeg: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/altar-balustrade-seg'),
  altarFinialPost: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/altar-finial-post'),

  // assets/meshes/focal-landmarks.pack.ts — 08 Boss High-Back Chair (1 piece)
  bossChair: assetGuid(PACKAGE_IDS.meshFocal, 'mesh/boss-chair'),

  // assets/meshes/architecture.pack.ts — 09 Clustered Gothic Columns (2 pieces)
  gothicColumn: assetGuid(PACKAGE_IDS.meshArch, 'mesh/gothic-column'),
  gothicPilaster: assetGuid(PACKAGE_IDS.meshArch, 'mesh/gothic-pilaster'),

  // assets/meshes/architecture.pack.ts — 10 Arcade, Lancet Wall, Vault, Floor, End Walls (8 pieces)
  arcadeBayArch: assetGuid(PACKAGE_IDS.meshArch, 'mesh/arcade-bay-arch'),
  aisleWallLancet: assetGuid(PACKAGE_IDS.meshArch, 'mesh/aisle-wall-lancet'),
  clerestoryWall: assetGuid(PACKAGE_IDS.meshArch, 'mesh/clerestory-wall'),
  ribbedVaultBay: assetGuid(PACKAGE_IDS.meshArch, 'mesh/ribbed-vault-bay'),
  aisleBalustrade: assetGuid(PACKAGE_IDS.meshArch, 'mesh/aisle-balustrade'),
  hallFloorSlab: assetGuid(PACKAGE_IDS.meshArch, 'mesh/hall-floor-slab'),
  endWallRose: assetGuid(PACKAGE_IDS.meshArch, 'mesh/end-wall-rose'),
  endWallEntrance: assetGuid(PACKAGE_IDS.meshArch, 'mesh/end-wall-entrance'),

  // assets/meshes/architecture.pack.ts — 11 Hinged Entrance Portal & Doors (3 pieces)
  entrancePortal: assetGuid(PACKAGE_IDS.meshArch, 'mesh/entrance-portal'),
  entranceDoorLeft: assetGuid(PACKAGE_IDS.meshArch, 'mesh/entrance-door-left'),
  entranceDoorRight: assetGuid(PACKAGE_IDS.meshArch, 'mesh/entrance-door-right'),

  // assets/meshes/props.pack.ts — 12 Candelabra & Candle Kit (6 pieces)
  candelabraTall: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candelabra-tall'),
  candelabraMid: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candelabra-mid'),
  candlePedestal: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candle-pedestal'),
  candleSingle: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candle-single'),
  candleCluster: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candle-cluster'),
  candleFlameQuad: assetGuid(PACKAGE_IDS.meshProps, 'mesh/candle-flame-quad'),

  // assets/meshes/props.pack.ts — Secondary Sanctuary Props (3 pieces)
  bannerTattered: assetGuid(PACKAGE_IDS.meshProps, 'mesh/banner-tattered'),
  pewBroken: assetGuid(PACKAGE_IDS.meshProps, 'mesh/pew-broken'),
  floorRubblePile: assetGuid(PACKAGE_IDS.meshProps, 'mesh/floor-rubble-pile'),

  // assets/water/shallow-water.pack.ts — 2 cm Shallow Water Sheet (1 piece)
  shallowWaterSheet: assetGuid(PACKAGE_IDS.shallowWater, 'mesh/shallow-water-sheet'),

  // assets/lighting/atmosphere.pack.ts — Window God-Ray Card (1 piece)
  windowGodRayCard: assetGuid(PACKAGE_IDS.atmosphere, 'mesh/window-god-ray-card'),
});

export type MeshKey = keyof typeof MESH_GUIDS;

/** Frozen Standard PBR MaterialAsset GUIDs authored in assets/materials.pack.ts. */
export const MATERIAL_GUIDS = Object.freeze({
  stoneFloor: assetGuid(PACKAGE_IDS.materials, 'material/stone-floor'),
  stoneFloorDry: assetGuid(PACKAGE_IDS.materials, 'material/stone-floor-dry'),
  archStone: assetGuid(PACKAGE_IDS.materials, 'material/arch-stone'),
  archStoneTrim: assetGuid(PACKAGE_IDS.materials, 'material/arch-stone-trim'),
  agedBronze: assetGuid(PACKAGE_IDS.materials, 'material/aged-bronze'),
  darkIron: assetGuid(PACKAGE_IDS.materials, 'material/dark-iron'),
  clockworkBronze: assetGuid(PACKAGE_IDS.materials, 'material/clockwork-bronze'),
  clockworkIron: assetGuid(PACKAGE_IDS.materials, 'material/clockwork-iron'),
  carvedWood: assetGuid(PACKAGE_IDS.materials, 'material/carved-wood'),
  crimsonVelvet: assetGuid(PACKAGE_IDS.materials, 'material/crimson-velvet'),
  crimsonBanner: assetGuid(PACKAGE_IDS.materials, 'material/crimson-banner'),
  glassRed: assetGuid(PACKAGE_IDS.materials, 'material/glass-red'),
  glassBlue: assetGuid(PACKAGE_IDS.materials, 'material/glass-blue'),
  glassAmber: assetGuid(PACKAGE_IDS.materials, 'material/glass-amber'),
  glassViolet: assetGuid(PACKAGE_IDS.materials, 'material/glass-violet'),
  glassLancet: assetGuid(PACKAGE_IDS.materials, 'material/glass-lancet'),
  roseKaleidoscopeGlass: assetGuid(PACKAGE_IDS.materials, 'material/rose-kaleidoscope-glass'),
  candleWax: assetGuid(PACKAGE_IDS.materials, 'material/candle-wax'),
  candleFlame: assetGuid(PACKAGE_IDS.materials, 'material/candle-flame'),
});

export type MaterialKey = keyof typeof MATERIAL_GUIDS;

/** Frozen SamplerAsset GUIDs across PBR materials, overcast equirect skybox, and shallow water. */
export const SAMPLER_GUIDS = Object.freeze({
  repeat: assetGuid(PACKAGE_IDS.materials, 'sampler/repeat'),
  clamp: assetGuid(PACKAGE_IDS.materials, 'sampler/clamp'),
  skybox: assetGuid(PACKAGE_IDS.skyOvercast, 'sampler/sky-overcast'),
  waterRepeat: assetGuid(PACKAGE_IDS.shallowWater, 'sampler/water-repeat'),
});

export interface PbrTextureSetGuids {
  readonly generator: AssetGuidType;
  readonly albedo: AssetGuidType;
  readonly normal: AssetGuidType;
  readonly metallicRoughness: AssetGuidType;
  readonly occlusion: AssetGuidType;
}

export interface EmissivePbrTextureSetGuids extends PbrTextureSetGuids {
  readonly emissive: AssetGuidType;
}

/** Matches 4-channel `gpuTextureOutputs(PACKAGE_IDS.materials, name, { outputs: { albedo, normal, 'metallic-roughness', occlusion } })`. */
function pbrTextureSet(name: string): PbrTextureSetGuids {
  return Object.freeze({
    generator: assetGuid(PACKAGE_IDS.materials, `generator/${name}`),
    albedo: assetGuid(PACKAGE_IDS.materials, `gpu-texture/${name}/albedo`),
    normal: assetGuid(PACKAGE_IDS.materials, `gpu-texture/${name}/normal`),
    metallicRoughness: assetGuid(PACKAGE_IDS.materials, `gpu-texture/${name}/metallic-roughness`),
    occlusion: assetGuid(PACKAGE_IDS.materials, `gpu-texture/${name}/occlusion`),
  });
}

/** Matches 5-channel `gpuTextureOutputs(PACKAGE_IDS.materials, name, { outputs: { albedo, normal, 'metallic-roughness', occlusion, emissive } })`. */
function emissivePbrTextureSet(name: string): EmissivePbrTextureSetGuids {
  return Object.freeze({
    ...pbrTextureSet(name),
    emissive: assetGuid(PACKAGE_IDS.materials, `gpu-texture/${name}/emissive`),
  });
}

/** Frozen GPU-generated PBR texture GUIDs authored in assets/materials.pack.ts. */
export const TEXTURE_GUIDS = Object.freeze({
  stoneFloor: pbrTextureSet('stone-floor'),
  archStone: pbrTextureSet('arch-stone'),
  archStoneTrim: pbrTextureSet('arch-stone-trim'),
  agedMetal: pbrTextureSet('aged-metal'),
  carvedWood: pbrTextureSet('carved-wood'),
  crimsonFabric: pbrTextureSet('crimson-fabric'),
  stainedGlass: emissivePbrTextureSet('stained-glass'),
  roseKaleidoscope: emissivePbrTextureSet('rose-kaleidoscope'),
  candle: emissivePbrTextureSet('candle'),
});

/** Frozen Light Function (`domain: 'light-function'`) shader and material GUIDs authored in assets/lighting/light-function.pack.ts. */
export const LIGHT_FUNCTION_GUIDS = Object.freeze({
  roseWindowShader: assetGuid(PACKAGE_IDS.lightFunction, 'shader/lf-rose-window'),
  roseWindowMaterial: assetGuid(PACKAGE_IDS.lightFunction, 'material/lf-rose-window'),
  sideLancetShader: assetGuid(PACKAGE_IDS.lightFunction, 'shader/lf-side-lancet'),
  sideLancetMaterial: assetGuid(PACKAGE_IDS.lightFunction, 'material/lf-side-lancet'),
});

/**
 * Frozen procedural overcast sky equirect GUIDs authored in assets/lighting/sky-overcast.pack.ts.
 * Bound to `SkyboxBackground.equirect` and `Skylight.equirect` (strictly zero VolumetricCloudLayer).
 */
export const SKY_GUIDS = Object.freeze({
  overcastEquirect: assetGuid(PACKAGE_IDS.skyOvercast, 'equirect/sky-overcast'),
  overcastTexture: assetGuid(PACKAGE_IDS.skyOvercast, 'texture/sky-overcast'),
  overcastSampler: SAMPLER_GUIDS.skybox,
});

/** Frozen interior atmospheric accent GUIDs authored in assets/lighting/atmosphere.pack.ts. */
export const ATMOSPHERE_GUIDS = Object.freeze({
  godRayMesh: MESH_GUIDS.windowGodRayCard,
  godRayMaterial: assetGuid(PACKAGE_IDS.atmosphere, 'material/window-god-ray'),
});

/** Frozen 3D full-moon disc material GUID authored in assets/lighting/sky-overcast.pack.ts. */
export const FULL_MOON_MATERIAL_GUID = assetGuid(
  PACKAGE_IDS.skyOvercast,
  'material/full-moon-disc',
);

/** Frozen post-processing assets authored in assets/lighting/post-process.pack.ts. */
export const POST_PROCESS_GUIDS = Object.freeze({
  gothicColorLut: assetGuid(PACKAGE_IDS.postProcess, 'texture/gothic-color-lut'),
});

/** Frozen 2 cm shallow water mesh, material, sampler, and GPU ripple texture GUIDs authored in assets/water/shallow-water.pack.ts. */
export const WATER_GUIDS = Object.freeze({
  sheetMesh: MESH_GUIDS.shallowWaterSheet,
  material: assetGuid(PACKAGE_IDS.shallowWater, 'material/shallow-water'),
  sampler: SAMPLER_GUIDS.waterRepeat,
  rippleGenerator: assetGuid(PACKAGE_IDS.shallowWater, 'generator/water-ripple'),
  rippleNormal: assetGuid(PACKAGE_IDS.shallowWater, 'gpu-texture/water-ripple/normal'),
  rippleRoughnessMask: assetGuid(
    PACKAGE_IDS.shallowWater,
    'gpu-texture/water-ripple/metallic-roughness',
  ),
});

/** Frozen UI Asset GUIDs authored under assets/viewer/debug-hud/. */
export const UI_GUIDS = Object.freeze({
  debugHud: assetGuid(PACKAGE_IDS.viewer, 'ui/debug-hud'),
});

/** Frozen SceneAsset GUID authored in assets/scene.pack.ts. */
export const SCENE_GUIDS = Object.freeze({
  sanctuary: assetGuid(PACKAGE_IDS.scene, 'scene/sanctuary'),
});

/** Frozen PluginAsset GUIDs across root (`forge.json`) and feature packs. */
export const PLUGIN_GUIDS = Object.freeze({
  engine: assetGuid(PACKAGE_IDS.game, 'plugin/engine'),
  frontend: assetGuid(PACKAGE_IDS.game, 'plugin/frontend'),
  build: assetGuid(PACKAGE_IDS.game, 'plugin/build'),
  world: assetGuid(PACKAGE_IDS.world, 'plugin/world'),
  viewer: assetGuid(PACKAGE_IDS.viewer, 'plugin/viewer'),
  clockworkAnim: assetGuid(PACKAGE_IDS.viewer, 'plugin/clockwork-anim'),
  atmosphere: assetGuid(PACKAGE_IDS.atmosphere, 'plugin/atmosphere'),
  shallowWater: assetGuid(PACKAGE_IDS.shallowWater, 'plugin/shallow-water'),
  lightFunction: assetGuid(PACKAGE_IDS.lightFunction, 'plugin/light-function'),
});

export type PluginKey = keyof typeof PLUGIN_GUIDS;
