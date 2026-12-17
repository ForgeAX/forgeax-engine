import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';
import {
  LF_MEDIA_GUIDS,
  LF_MEDIA_REFS,
  LF_SAMPLER_KEYS,
  LF_SAMPLER_REFS,
  LF_TEXTURE_GENERATOR_NAMES,
  LF_TEXTURE_KEYS,
  LF_TEXTURE_REFS,
} from '@forgeax-assets/light-function/references';
import {
  LF_MATERIAL_KEYS,
  LF_MATERIAL_REFS,
  LF_STRESS_LIGHT_COUNT,
} from '@forgeax-assets/light-function-materials/references';

export {
  LF_MATERIAL_KEYS,
  LF_MATERIAL_REFS,
  LF_MEDIA_GUIDS,
  LF_MEDIA_REFS,
  LF_SAMPLER_KEYS,
  LF_SAMPLER_REFS,
  LF_STRESS_LIGHT_COUNT,
  LF_TEXTURE_GENERATOR_NAMES,
  LF_TEXTURE_KEYS,
  LF_TEXTURE_REFS,
};

export function guidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

export function assetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

/**
 * Stable deterministic PackageIds for every ScriptablePack owned by apps/light-function.
 * Shared Light Function textures/materials live in @forgeax-assets/light-function.
 */
export const PACKAGE_IDS = Object.freeze({
  textures: definePackageId('019fc100-1000-7000-8000-000000000000'),
  materials: definePackageId('019fc100-2000-7000-8000-000000000000'),
  geometry: definePackageId('019fc100-3000-7000-8000-000000000000'),
  scene: definePackageId('019fc100-4000-7000-8000-000000000000'),
  engine: definePackageId('019fc100-5000-7000-8000-000000000000'),
  build: definePackageId('019fc100-5100-7000-8000-000000000000'),
  ui: definePackageId('019fc100-6000-7000-8000-000000000000'),
  uiPlugin: definePackageId('019fc100-6100-7000-8000-000000000000'),
});

/** Outgoing direction of the global night moonlight DirectionalLight (Zone D). */
export const MOON_OUTGOING_DIRECTION = [-0.35, -0.78, -0.52] as const;

// ---------------------------------------------------------------------------
// Samplers (repeatAniso owned locally; LF samplers imported from @forgeax-assets/light-function)
// ---------------------------------------------------------------------------

export const SAMPLER_KEYS = Object.freeze({
  repeatAniso: 'sampler/repeat-aniso',
} as const);

export const SAMPLER_REFS = Object.freeze({
  repeatAniso: assetGuid(PACKAGE_IDS.textures, SAMPLER_KEYS.repeatAniso),
  clampLinear: LF_SAMPLER_REFS.clampLinear,
  repeatLinear: LF_SAMPLER_REFS.repeatLinear,
  curveLut: LF_SAMPLER_REFS.curveLut,
});

// ---------------------------------------------------------------------------
// GPU Procedural Courtyard Surface Textures (owned by assets/textures/textures.pack.ts)
// Keys match `gpuTextureOutputs(PACKAGE_IDS.textures, <generatorName>, { outputs })`
// -> `gpu-texture/<generatorName>/<outputName>`
// ---------------------------------------------------------------------------

export const TEXTURE_GENERATOR_NAMES = Object.freeze({
  redBrick: 'red-brick',
  woodDeck: 'wood-deck',
  poolMosaic: 'pool-mosaic',
  waterRipple: 'water-ripple',
  slatePaving: 'slate-paving',
  graniteStone: 'granite-stone',
  veinedMarble: 'veined-marble',
  galleryPlaster: 'gallery-plaster',
  brushedMetal: 'brushed-metal',
} as const);

export const TEXTURE_KEYS = Object.freeze({
  redBrickAlbedo: 'gpu-texture/red-brick/albedo',
  redBrickNormal: 'gpu-texture/red-brick/normal',
  redBrickOrm: 'gpu-texture/red-brick/orm',

  woodDeckAlbedo: 'gpu-texture/wood-deck/albedo',
  woodDeckNormal: 'gpu-texture/wood-deck/normal',
  woodDeckOrm: 'gpu-texture/wood-deck/orm',

  poolMosaicAlbedo: 'gpu-texture/pool-mosaic/albedo',
  poolMosaicNormal: 'gpu-texture/pool-mosaic/normal',
  poolMosaicOrm: 'gpu-texture/pool-mosaic/orm',

  waterRippleNormal: 'gpu-texture/water-ripple/normal',

  slatePavingAlbedo: 'gpu-texture/slate-paving/albedo',
  slatePavingNormal: 'gpu-texture/slate-paving/normal',
  slatePavingOrm: 'gpu-texture/slate-paving/orm',

  graniteStoneAlbedo: 'gpu-texture/granite-stone/albedo',
  graniteStoneNormal: 'gpu-texture/granite-stone/normal',
  graniteStoneOrm: 'gpu-texture/granite-stone/orm',

  veinedMarbleAlbedo: 'gpu-texture/veined-marble/albedo',
  veinedMarbleNormal: 'gpu-texture/veined-marble/normal',
  veinedMarbleOrm: 'gpu-texture/veined-marble/orm',

  galleryPlasterAlbedo: 'gpu-texture/gallery-plaster/albedo',
  galleryPlasterNormal: 'gpu-texture/gallery-plaster/normal',
  galleryPlasterOrm: 'gpu-texture/gallery-plaster/orm',

  brushedMetalNormal: 'gpu-texture/brushed-metal/normal',
  brushedMetalOrm: 'gpu-texture/brushed-metal/orm',
} as const);

export const TEXTURE_REFS = Object.freeze({
  redBrickAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.redBrickAlbedo),
  redBrickNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.redBrickNormal),
  redBrickOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.redBrickOrm),

  woodDeckAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.woodDeckAlbedo),
  woodDeckNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.woodDeckNormal),
  woodDeckOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.woodDeckOrm),

  poolMosaicAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.poolMosaicAlbedo),
  poolMosaicNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.poolMosaicNormal),
  poolMosaicOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.poolMosaicOrm),

  waterRippleNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.waterRippleNormal),

  slatePavingAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.slatePavingAlbedo),
  slatePavingNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.slatePavingNormal),
  slatePavingOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.slatePavingOrm),

  graniteStoneAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.graniteStoneAlbedo),
  graniteStoneNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.graniteStoneNormal),
  graniteStoneOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.graniteStoneOrm),

  veinedMarbleAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.veinedMarbleAlbedo),
  veinedMarbleNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.veinedMarbleNormal),
  veinedMarbleOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.veinedMarbleOrm),

  galleryPlasterAlbedo: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.galleryPlasterAlbedo),
  galleryPlasterNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.galleryPlasterNormal),
  galleryPlasterOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.galleryPlasterOrm),

  brushedMetalNormal: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.brushedMetalNormal),
  brushedMetalOrm: assetGuid(PACKAGE_IDS.textures, TEXTURE_KEYS.brushedMetalOrm),
});

// ---------------------------------------------------------------------------
// Courtyard Surface Materials (owned by assets/materials/materials.pack.ts)
// ---------------------------------------------------------------------------

export const MATERIAL_KEYS = Object.freeze({
  // Architectural PBR & Water
  redBrick: 'material/red-brick',
  woodDeck: 'material/wood-deck',
  poolMosaic: 'material/pool-mosaic',
  poolWater: 'material/pool-water',
  slatePaving: 'material/slate-paving',
  horizonGround: 'material/horizon-ground',
  graniteStone: 'material/granite-stone',
  veinedMarble: 'material/veined-marble',
  galleryPlaster: 'material/gallery-plaster',

  // Zone A & B Hero Props
  brushedGold: 'material/brushed-gold',
  ceramicVase: 'material/ceramic-vase',
  obsidianGloss: 'material/obsidian-gloss',
  darkChrome: 'material/dark-chrome',
  gyroBrass: 'material/gyro-brass',
  gyroTitanium: 'material/gyro-titanium',
  rockStone: 'material/rock-stone',
  shrubFoliage: 'material/shrub-foliage',

  // Zone C Optical, Translucent & Medium Showcase
  frostedGlass: 'material/frosted-glass',
  tintedGlass: 'material/tinted-glass',
  jadeMedium: 'material/jade-medium',
  calibMetal01: 'material/calib-metal-01',
  calibMetal03: 'material/calib-metal-03',
  calibMetal05: 'material/calib-metal-05',
  calibMetal07: 'material/calib-metal-07',
  calibMetal09: 'material/calib-metal-09',
  polyCrystal: 'material/poly-crystal',

  // Zone E Props & Light Fixture Shells
  bronzePlanter: 'material/bronze-planter',
  copperTray: 'material/copper-tray',
  fixtureHousing: 'material/fixture-housing',
  fixtureAccent: 'material/fixture-accent',
} as const);

export const MATERIAL_REFS = Object.freeze({
  redBrick: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.redBrick),
  woodDeck: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.woodDeck),
  poolMosaic: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.poolMosaic),
  poolWater: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.poolWater),
  slatePaving: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.slatePaving),
  horizonGround: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.horizonGround),
  graniteStone: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.graniteStone),
  veinedMarble: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.veinedMarble),
  galleryPlaster: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.galleryPlaster),

  brushedGold: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.brushedGold),
  ceramicVase: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.ceramicVase),
  obsidianGloss: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.obsidianGloss),
  darkChrome: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.darkChrome),
  gyroBrass: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.gyroBrass),
  gyroTitanium: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.gyroTitanium),
  rockStone: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.rockStone),
  shrubFoliage: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.shrubFoliage),

  frostedGlass: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.frostedGlass),
  tintedGlass: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.tintedGlass),
  jadeMedium: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.jadeMedium),
  calibMetal01: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.calibMetal01),
  calibMetal03: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.calibMetal03),
  calibMetal05: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.calibMetal05),
  calibMetal07: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.calibMetal07),
  calibMetal09: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.calibMetal09),
  polyCrystal: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.polyCrystal),

  bronzePlanter: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.bronzePlanter),
  copperTray: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.copperTray),
  fixtureHousing: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.fixtureHousing),
  fixtureAccent: assetGuid(PACKAGE_IDS.materials, MATERIAL_KEYS.fixtureAccent),
});

// ---------------------------------------------------------------------------
// Procedural 3D Meshes (owned by assets/geometry/geometry.pack.ts)
// ---------------------------------------------------------------------------

export const MESH_KEYS = Object.freeze({
  // Zone A — Hero Stage
  poolBasin: 'mesh/zone-a/pool-basin',
  poolCoping: 'mesh/zone-a/pool-coping',
  poolWaterSurface: 'mesh/zone-a/pool-water-surface',
  poolPedestal: 'mesh/zone-a/pool-pedestal',
  poolTiltedRing: 'mesh/zone-a/pool-tilted-ring',
  brickWallBody: 'mesh/zone-a/brick-wall-body',
  brickWallFrame: 'mesh/zone-a/brick-wall-frame',
  woodDeck: 'mesh/zone-a/wood-deck',
  woodTorus: 'mesh/zone-a/wood-torus',
  ceramicVase: 'mesh/zone-a/ceramic-vase',
  obsidianSphere: 'mesh/zone-a/obsidian-sphere',

  // Zone B — West Lantern Pavilion
  pavilionStructure: 'mesh/zone-b/pavilion-structure',
  lanternFrame: 'mesh/zone-b/lantern-frame',
  twistedColumn: 'mesh/zone-b/twisted-column',
  marbleArch: 'mesh/zone-b/marble-arch',
  gyroPedestal: 'mesh/zone-b/gyro-pedestal',
  gyroOuterRing: 'mesh/zone-b/gyro-outer-ring',
  gyroInnerRing: 'mesh/zone-b/gyro-inner-ring',
  gyroCoreHub: 'mesh/zone-b/gyro-core-hub',
  rockCluster: 'mesh/zone-b/rock-cluster',
  shrubCluster: 'mesh/zone-b/shrub-cluster',

  // Zone C — East Gallery & Medium Showcase
  galleryShell: 'mesh/zone-c/gallery-shell',
  galleryCurvedWall: 'mesh/zone-c/gallery-curved-wall',
  galleryDomeAlcove: 'mesh/zone-c/gallery-dome-alcove',
  glassScreenFrame: 'mesh/zone-c/glass-screen-frame',
  frostedGlassPane: 'mesh/zone-c/frosted-glass-pane',
  tintedGlassPane: 'mesh/zone-c/tinted-glass-pane',
  jadeStand: 'mesh/zone-c/jade-stand',
  jadeMediumBlock: 'mesh/zone-c/jade-medium-block',
  calibBench: 'mesh/zone-c/calib-bench',
  calibSphere01: 'mesh/zone-c/calib-sphere-01',
  calibSphere03: 'mesh/zone-c/calib-sphere-03',
  calibSphere05: 'mesh/zone-c/calib-sphere-05',
  calibSphere07: 'mesh/zone-c/calib-sphere-07',
  calibSphere09: 'mesh/zone-c/calib-sphere-09',
  crystalPedestal: 'mesh/zone-c/crystal-pedestal',
  polyCrystal: 'mesh/zone-c/poly-crystal',

  // Zone D — Courtyard Ground & North FadeDistance Ruler Array
  courtyardGround: 'mesh/zone-d/courtyard-ground',
  horizonApron: 'mesh/zone-d/horizon-apron',
  perimeterWalls: 'mesh/zone-d/perimeter-walls',
  rulerPillarTall: 'mesh/zone-d/ruler-pillar-tall',
  rulerPillarShort: 'mesh/zone-d/ruler-pillar-short',

  // Zone E — South 6-Pillar Corridor & Orthogonal Pedestal
  corridorWalkway: 'mesh/zone-e/corridor-walkway',
  corridorColumn: 'mesh/zone-e/corridor-column',
  corridorCanopy: 'mesh/zone-e/corridor-canopy',
  bronzePlanter: 'mesh/zone-e/bronze-planter',
  orthogonalPedestal: 'mesh/zone-e/orthogonal-pedestal',
  copperTray: 'mesh/zone-e/copper-tray',
  hyperbolicPillar: 'mesh/zone-e/hyperbolic-pillar',

  // Light Fixture Visual Shells
  spotFixtureShell: 'mesh/fixture/spot-shell',
  spotFixturePointer: 'mesh/fixture/spot-pointer',
  pointFixtureShell: 'mesh/fixture/point-shell',
  rectFixtureFrame: 'mesh/fixture/rect-frame',
  rectFixtureDiffuser: 'mesh/fixture/rect-diffuser',
} as const);

export const MESH_REFS = Object.freeze({
  poolBasin: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.poolBasin),
  poolCoping: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.poolCoping),
  poolWaterSurface: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.poolWaterSurface),
  poolPedestal: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.poolPedestal),
  poolTiltedRing: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.poolTiltedRing),
  brickWallBody: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.brickWallBody),
  brickWallFrame: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.brickWallFrame),
  woodDeck: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.woodDeck),
  woodTorus: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.woodTorus),
  ceramicVase: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.ceramicVase),
  obsidianSphere: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.obsidianSphere),

  pavilionStructure: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.pavilionStructure),
  lanternFrame: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.lanternFrame),
  twistedColumn: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.twistedColumn),
  marbleArch: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.marbleArch),
  gyroPedestal: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.gyroPedestal),
  gyroOuterRing: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.gyroOuterRing),
  gyroInnerRing: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.gyroInnerRing),
  gyroCoreHub: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.gyroCoreHub),
  rockCluster: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.rockCluster),
  shrubCluster: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.shrubCluster),

  galleryShell: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.galleryShell),
  galleryCurvedWall: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.galleryCurvedWall),
  galleryDomeAlcove: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.galleryDomeAlcove),
  glassScreenFrame: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.glassScreenFrame),
  frostedGlassPane: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.frostedGlassPane),
  tintedGlassPane: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.tintedGlassPane),
  jadeStand: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.jadeStand),
  jadeMediumBlock: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.jadeMediumBlock),
  calibBench: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibBench),
  calibSphere01: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibSphere01),
  calibSphere03: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibSphere03),
  calibSphere05: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibSphere05),
  calibSphere07: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibSphere07),
  calibSphere09: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.calibSphere09),
  crystalPedestal: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.crystalPedestal),
  polyCrystal: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.polyCrystal),

  courtyardGround: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.courtyardGround),
  horizonApron: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.horizonApron),
  perimeterWalls: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.perimeterWalls),
  rulerPillarTall: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.rulerPillarTall),
  rulerPillarShort: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.rulerPillarShort),

  corridorWalkway: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.corridorWalkway),
  corridorColumn: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.corridorColumn),
  corridorCanopy: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.corridorCanopy),
  bronzePlanter: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.bronzePlanter),
  orthogonalPedestal: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.orthogonalPedestal),
  copperTray: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.copperTray),
  hyperbolicPillar: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.hyperbolicPillar),

  spotFixtureShell: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.spotFixtureShell),
  spotFixturePointer: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.spotFixturePointer),
  pointFixtureShell: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.pointFixtureShell),
  rectFixtureFrame: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.rectFixtureFrame),
  rectFixtureDiffuser: assetGuid(PACKAGE_IDS.geometry, MESH_KEYS.rectFixtureDiffuser),
});

// ---------------------------------------------------------------------------
// Scene, UI & Plugin Roots
// ---------------------------------------------------------------------------

export const SCENE_KEYS = Object.freeze({
  courtyard: 'scene/courtyard',
} as const);

export const SCENE_REFS = Object.freeze({
  courtyard: assetGuid(PACKAGE_IDS.scene, SCENE_KEYS.courtyard),
});

export const UI_REFS = Object.freeze({
  /** Sub-asset GUID used in assets/ui/hud.ui.html.meta.json */
  hudGuidText: '019fc100-6000-7000-8000-000000000001' as const,
  hudSourceKey: 'ui/hud' as const,
});

export const PLUGIN_KEYS = Object.freeze({
  engineRoot: 'plugin/engine',
  frontendRoot: 'plugin/host',
  buildRoot: 'plugin/build',
} as const);

export const PLUGIN_REFS = Object.freeze({
  engineRoot: assetGuid(PACKAGE_IDS.engine, PLUGIN_KEYS.engineRoot),
  frontendRoot: assetGuid(PACKAGE_IDS.uiPlugin, PLUGIN_KEYS.frontendRoot),
  buildRoot: assetGuid(PACKAGE_IDS.build, PLUGIN_KEYS.buildRoot),
});
