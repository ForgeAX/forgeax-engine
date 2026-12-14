import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];
export type QuatTuple = readonly [number, number, number, number];

/** Formats a branded AssetGuid into its canonical 36-char RFC 4122 UUID string. */
export function guidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

/** Derives a deterministic UUIDv5 AssetGuid from a Pack namespace and sourceKey. */
export function kitAssetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

/** Converts degrees to radians. */
export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Deterministic Mulberry32 PRNG (use seeded generation in all Pack builds and simulation). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stable Pack namespaces owned by the player library, including the hunter art Pack.
 * Isolated from any host game's namespace so the library mounts cleanly in any ForgeAX v3 project.
 */
export const KIT_PACKAGE_IDS = Object.freeze({
  materials: definePackageId('019d9a00-0100-7000-8000-000000000000'),
  ashenHunter: definePackageId('90bd835d-108f-5538-a759-0871d376c4d6'),
  meshKnight: definePackageId('019d9a00-0200-7000-8000-000000000000'),
  meshWeapon: definePackageId('019d9a00-0300-7000-8000-000000000000'),
  meshDummy: definePackageId('019d9a00-0400-7000-8000-000000000000'),
  vfx: definePackageId('019d9a00-0500-7000-8000-000000000000'),
  runtime: definePackageId('019d9a00-0600-7000-8000-000000000000'),
  hud: definePackageId('019d9a00-0700-7000-8000-000000000000'),
});

export type KitPackageKey = keyof typeof KIT_PACKAGE_IDS;

/** Canonical material slot names shared across procedural meshes and material packs. */
export const KIT_MATERIAL_SLOTS = Object.freeze({
  knightArmor: 'souls-knight-armor',
  knightTrim: 'souls-knight-trim',
  knightCloak: 'souls-knight-cloak',
  knightLeather: 'souls-knight-leather',
  swordBlade: 'souls-sword-blade',
  swordGuard: 'souls-sword-guard',
  swordGrip: 'souls-sword-grip',
  dummyIron: 'souls-dummy-iron',
  dummyWood: 'souls-dummy-wood',
  slashRibbon: 'souls-slash-ribbon',
  sparkParticle: 'souls-spark-particle',
} as const);

export type KitMaterialSlot = (typeof KIT_MATERIAL_SLOTS)[keyof typeof KIT_MATERIAL_SLOTS];

/** WGSL shader module identifiers for `assets/player/shaders/**\/*.wgsl`. */
export const KIT_SHADER_MODULES = Object.freeze({
  knightArmor: 'souls_player::knight_armor',
  knightCloak: 'souls_player::knight_cloak',
  greatswordSteel: 'souls_player::greatsword_steel',
  slashRibbon: 'souls_player::slash_ribbon',
  sparkParticle: 'souls_player::spark_particle',
} as const);

/** Deterministic AssetGuids for procedural meshes authored by `assets/meshes/*.pack.ts`. */
export const KIT_MESH_GUIDS = Object.freeze({
  knightBody: kitAssetGuid(KIT_PACKAGE_IDS.meshKnight, 'mesh/souls-knight-body'),
  knightCloak: kitAssetGuid(KIT_PACKAGE_IDS.meshKnight, 'mesh/souls-knight-cloak'),
  knightHead: kitAssetGuid(KIT_PACKAGE_IDS.meshKnight, 'mesh/souls-knight-head'),
  knightLimbSegment: kitAssetGuid(KIT_PACKAGE_IDS.meshKnight, 'mesh/souls-knight-limb'),
  greatsword: kitAssetGuid(KIT_PACKAGE_IDS.meshWeapon, 'mesh/souls-claymore-2h'),
  practiceDummy: kitAssetGuid(KIT_PACKAGE_IDS.meshDummy, 'mesh/souls-practice-dummy'),
  practiceDummySword: kitAssetGuid(KIT_PACKAGE_IDS.meshDummy, 'mesh/souls-dummy-sword'),
});

/** Deterministic AssetGuids for procedural PBR materials authored by `assets/materials.pack.ts`. */
export const KIT_MATERIAL_GUIDS = Object.freeze({
  knightArmor: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-knight-armor'),
  knightTrim: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-knight-trim'),
  knightCloak: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-knight-cloak'),
  knightLeather: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-knight-leather'),
  swordBlade: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-sword-blade'),
  swordGuard: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-sword-guard'),
  swordGrip: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-sword-grip'),
  dummyIron: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-dummy-iron'),
  dummyWood: kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-dummy-wood'),
  slashRibbon: kitAssetGuid(KIT_PACKAGE_IDS.vfx, 'material/souls-slash-ribbon'),
  sparkParticle: kitAssetGuid(KIT_PACKAGE_IDS.vfx, 'material/souls-spark-particle'),
});

/** Deterministic AssetGuids for Cordis plugins and UI assets. */
export const KIT_PLUGIN_GUIDS = Object.freeze({
  playerController: kitAssetGuid(KIT_PACKAGE_IDS.runtime, 'plugin/souls-player-controller'),
  playerVfx: kitAssetGuid(KIT_PACKAGE_IDS.vfx, 'plugin/souls-player-vfx'),
  soulsHud: kitAssetGuid(KIT_PACKAGE_IDS.hud, 'plugin/souls-hud'),
});

export const KIT_UI_GUIDS = Object.freeze({
  soulsHudUi: kitAssetGuid(KIT_PACKAGE_IDS.hud, 'ui/souls-hud'),
});

export const HUNTER_MESH_KEYS = ['body','coat','scarf','hat','greatsword'] as const;
export const HUNTER_SKELETON_GUID = kitAssetGuid(KIT_PACKAGE_IDS.ashenHunter,'skeleton/ashen-hunter');
export const hunterMeshGuid = (key: typeof HUNTER_MESH_KEYS[number]) => kitAssetGuid(KIT_PACKAGE_IDS.ashenHunter,'mesh/'+key);
