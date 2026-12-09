import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok, type AssetGuid, type MaterialRootAsset } from '@forgeax/engine/types';
import {
  MATERIAL_KEYS,
  PACKAGE_IDS,
  SAMPLER_REFS,
  TEXTURE_REFS,
} from '../shared/asset-refs.ts';
import { EXTRA_TEXTURE_REFS } from '../textures/extra-texture-refs.ts';

function tex(
  texture: AssetGuid,
  scale?: readonly [number, number],
  sampler: AssetGuid = SAMPLER_REFS.repeatAniso,
) {
  return scale === undefined
    ? { texture, sampler }
    : { texture, sampler, coordinates: { transform: { scale: [scale[0], scale[1]] as [number, number] } } };
}

const FORWARD_ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

function calibrationMetal(roughness: number): MaterialRootAsset {
  return Materials.standard({
    baseColor: Materials.srgb([0.82, 0.84, 0.88, 1]),
    metallic: 0.96,
    roughness,
    normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [2.5, 2.5]),
    normalScale: [0.12, 0.12],
  });
}

// Optical pool water material tuned for the -1.2m dark-night pool:
// Standard PBR Forward Transmission with GPU-generated micro-ripple normal,
// real screen-space refraction of the submerged cyan mosaic tiles & pedestal,
// Beer-Lambert aquatic attenuation, and clustered direct spotlight specular highlights.
const poolWaterMaterial: MaterialRootAsset = Materials.standard({
  baseColor: Materials.srgb([0.74, 0.92, 0.96, 1]),
  metallic: 0,
  roughness: 0.04,
  transmission: 0.96,
  ior: 1.333,
  thickness: 1.15,
  attenuationColor: [0.18, 0.74, 0.84],
  attenuationDistance: 2.1,
  normalTexture: tex(TEXTURE_REFS.waterRippleNormal, [0.55, 0.55]),
  normalScale: [0.35, 0.35],
  renderState: { cullMode: 'none' },
});

// Thick imperial-jade / emerald optical volume material for Zone C:
// Standard PBR Forward Transmission with high-IOR Beer-Lambert emerald attenuation,
// procedural veined nephrite albedo, and subtle carved-polish normal relief.
const jadeMediumMaterial: MaterialRootAsset = Materials.standard({
  baseColor: [1, 1, 1, 1],
  baseColorTexture: tex(EXTRA_TEXTURE_REFS.jadeVeinsAlbedo, [1.5, 1.5]),
  normalTexture: tex(EXTRA_TEXTURE_REFS.jadeVeinsNormal, [1.5, 1.5]),
  normalScale: [0.34, 0.34],
  metallic: 0,
  roughness: 0.14,
  transmission: 0.88,
  ior: 1.66,
  thickness: 1.15,
  attenuationColor: [0.06, 0.80, 0.36],
  attenuationDistance: 0.68,
  emissive: Materials.srgb([0.04, 0.20, 0.11]),
  emissiveIntensity: 0.38,
});

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.materials,
  name: 'Courtyard / Surface Materials',
  build: () =>
    ok({
      // -----------------------------------------------------------------------
      // Architectural PBR & Water
      // Assumes metric UVs (1 UV unit = 1 meter) on architectural geometry.
      // -----------------------------------------------------------------------
      [MATERIAL_KEYS.redBrick]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.redBrickAlbedo, [1, 1]),
        normalTexture: tex(TEXTURE_REFS.redBrickNormal, [1, 1]),
        normalScale: [1.35, 1.35],
        metallicRoughnessTexture: tex(TEXTURE_REFS.redBrickOrm, [1, 1]),
        occlusionTexture: tex(TEXTURE_REFS.redBrickOrm, [1, 1]),
        occlusionStrength: 0.9,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.woodDeck]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.woodDeckAlbedo, [1, 1]),
        normalTexture: tex(TEXTURE_REFS.woodDeckNormal, [1, 1]),
        normalScale: [1.15, 1.15],
        metallicRoughnessTexture: tex(TEXTURE_REFS.woodDeckOrm, [1, 1]),
        occlusionTexture: tex(TEXTURE_REFS.woodDeckOrm, [1, 1]),
        occlusionStrength: 0.85,
        metallic: 0,
        roughness: 1,
        anisotropyStrength: 0.35,
      }),
      [MATERIAL_KEYS.poolMosaic]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.poolMosaicAlbedo, [1, 1]),
        normalTexture: tex(TEXTURE_REFS.poolMosaicNormal, [1, 1]),
        normalScale: [1.1, 1.1],
        metallicRoughnessTexture: tex(TEXTURE_REFS.poolMosaicOrm, [1, 1]),
        occlusionTexture: tex(TEXTURE_REFS.poolMosaicOrm, [1, 1]),
        occlusionStrength: 0.8,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.poolWater]: poolWaterMaterial,
      [MATERIAL_KEYS.slatePaving]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.slatePavingAlbedo, [0.45, 0.45]),
        normalTexture: tex(TEXTURE_REFS.slatePavingNormal, [0.45, 0.45]),
        normalScale: [1.2, 1.2],
        metallicRoughnessTexture: tex(TEXTURE_REFS.slatePavingOrm, [0.45, 0.45]),
        occlusionTexture: tex(TEXTURE_REFS.slatePavingOrm, [0.45, 0.45]),
        occlusionStrength: 0.85,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.horizonGround]: Materials.standard({
        baseColor: [0.46, 0.48, 0.54, 1],
        baseColorTexture: tex(TEXTURE_REFS.slatePavingAlbedo, [0.3, 0.3]),
        normalTexture: tex(TEXTURE_REFS.slatePavingNormal, [0.3, 0.3]),
        normalScale: [0.85, 0.85],
        metallicRoughnessTexture: tex(TEXTURE_REFS.slatePavingOrm, [0.3, 0.3]),
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.graniteStone]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.graniteStoneAlbedo, [0.65, 0.65]),
        normalTexture: tex(TEXTURE_REFS.graniteStoneNormal, [0.65, 0.65]),
        normalScale: [1.0, 1.0],
        metallicRoughnessTexture: tex(TEXTURE_REFS.graniteStoneOrm, [0.65, 0.65]),
        occlusionTexture: tex(TEXTURE_REFS.graniteStoneOrm, [0.65, 0.65]),
        occlusionStrength: 0.75,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.veinedMarble]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.veinedMarbleAlbedo, [0.8, 0.8]),
        normalTexture: tex(TEXTURE_REFS.veinedMarbleNormal, [0.8, 0.8]),
        normalScale: [0.7, 0.7],
        metallicRoughnessTexture: tex(TEXTURE_REFS.veinedMarbleOrm, [0.8, 0.8]),
        occlusionTexture: tex(TEXTURE_REFS.veinedMarbleOrm, [0.8, 0.8]),
        occlusionStrength: 0.65,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.galleryPlaster]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(TEXTURE_REFS.galleryPlasterAlbedo, [0.6, 0.6]),
        normalTexture: tex(TEXTURE_REFS.galleryPlasterNormal, [0.6, 0.6]),
        normalScale: [0.75, 0.75],
        metallicRoughnessTexture: tex(TEXTURE_REFS.galleryPlasterOrm, [0.6, 0.6]),
        occlusionTexture: tex(TEXTURE_REFS.galleryPlasterOrm, [0.6, 0.6]),
        occlusionStrength: 0.6,
        metallic: 0,
        roughness: 1,
      }),

      // -----------------------------------------------------------------------
      // Zone A & B Hero Props
      // -----------------------------------------------------------------------
      [MATERIAL_KEYS.brushedGold]: Materials.standard({
        baseColor: Materials.srgb([0.96, 0.78, 0.34, 1]),
        metallic: 0.95,
        roughness: 0.26,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [2.5, 2.5]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [2.5, 2.5]),
        normalScale: [0.36, 0.36],
        anisotropyStrength: 0.65,
      }),
      [MATERIAL_KEYS.ceramicVase]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(EXTRA_TEXTURE_REFS.terracottaCeramicAlbedo, [1.5, 1.5]),
        normalTexture: tex(EXTRA_TEXTURE_REFS.terracottaCeramicNormal, [1.5, 1.5]),
        normalScale: [0.85, 0.85],
        metallicRoughnessTexture: tex(EXTRA_TEXTURE_REFS.terracottaCeramicOrm, [1.5, 1.5]),
        occlusionTexture: tex(EXTRA_TEXTURE_REFS.terracottaCeramicOrm, [1.5, 1.5]),
        occlusionStrength: 0.7,
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.obsidianGloss]: Materials.surface({
        shadingModel: 'clear-coat',
        baseColor: Materials.srgb([0.045, 0.052, 0.068, 1]),
        metallic: 0.06,
        roughness: 0.08,
        ior: 1.54,
        clearcoat: 0.92,
        clearcoatRoughness: 0.04,
      }),
      [MATERIAL_KEYS.darkChrome]: Materials.standard({
        baseColor: Materials.srgb([0.34, 0.37, 0.42, 1]),
        metallic: 0.96,
        roughness: 0.22,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [2, 3]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [2, 3]),
        normalScale: [0.24, 0.24],
      }),
      [MATERIAL_KEYS.gyroBrass]: Materials.standard({
        baseColor: Materials.srgb([0.86, 0.67, 0.30, 1]),
        metallic: 0.94,
        roughness: 0.28,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [3, 2]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [3, 2]),
        normalScale: [0.30, 0.30],
      }),
      [MATERIAL_KEYS.gyroTitanium]: Materials.standard({
        baseColor: Materials.srgb([0.66, 0.70, 0.75, 1]),
        metallic: 0.92,
        roughness: 0.32,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [3, 2]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [3, 2]),
        normalScale: [0.26, 0.26],
      }),
      [MATERIAL_KEYS.rockStone]: Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: tex(EXTRA_TEXTURE_REFS.gardenRockAlbedo),
        normalTexture: tex(EXTRA_TEXTURE_REFS.gardenRockNormal),
        normalScale: [1.25, 1.25],
        metallicRoughnessTexture: tex(EXTRA_TEXTURE_REFS.gardenRockOrm),
        occlusionTexture: tex(EXTRA_TEXTURE_REFS.gardenRockOrm),
        occlusionStrength: 0.85,
        triplanar: { space: 'object', scale: 0.75, sharpness: 4 },
        metallic: 0,
        roughness: 1,
      }),
      [MATERIAL_KEYS.shrubFoliage]: Materials.surface({
        shadingModel: 'two-sided-foliage',
        baseColor: Materials.srgb([0.14, 0.30, 0.16, 1]),
        metallic: 0,
        roughness: 0.76,
        diffuseTransmission: 0.38,
        diffuseTransmissionColor: Materials.srgb([0.22, 0.50, 0.18]),
      }),

      // -----------------------------------------------------------------------
      // Zone C — Forward Translucent Glass, Optical Jade & Calibration
      // -----------------------------------------------------------------------
      [MATERIAL_KEYS.frostedGlass]: Materials.standard({
        baseColor: Materials.srgb([0.84, 0.92, 0.98, 0.40]),
        metallic: 0,
        roughness: 0.38,
        ior: 1.52,
        specular: 1.0,
        emissive: Materials.srgb([0.60, 0.78, 0.90]),
        emissiveIntensity: 0.28,
        normalTexture: tex(EXTRA_TEXTURE_REFS.frostedGlassNormal, [4, 4]),
        normalScale: [0.42, 0.42],
        queue: 3000,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: FORWARD_ALPHA_BLEND,
        },
      }),
      [MATERIAL_KEYS.tintedGlass]: Materials.standard({
        baseColor: Materials.srgb([0.95, 0.58, 0.16, 0.42]),
        metallic: 0,
        roughness: 0.08,
        ior: 1.52,
        specular: 1.0,
        emissive: Materials.srgb([0.96, 0.50, 0.12]),
        emissiveIntensity: 0.34,
        queue: 3000,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: FORWARD_ALPHA_BLEND,
        },
      }),
      [MATERIAL_KEYS.jadeMedium]: jadeMediumMaterial,
      [MATERIAL_KEYS.calibMetal01]: calibrationMetal(0.1),
      [MATERIAL_KEYS.calibMetal03]: calibrationMetal(0.3),
      [MATERIAL_KEYS.calibMetal05]: calibrationMetal(0.5),
      [MATERIAL_KEYS.calibMetal07]: calibrationMetal(0.7),
      [MATERIAL_KEYS.calibMetal09]: calibrationMetal(0.9),
      [MATERIAL_KEYS.polyCrystal]: Materials.standard({
        baseColor: Materials.srgb([0.78, 0.90, 1.0, 1]),
        metallic: 0,
        roughness: 0.06,
        transmission: 0.86,
        ior: 1.72,
        thickness: 0.55,
        attenuationColor: [0.36, 0.78, 0.98],
        attenuationDistance: 1.15,
        iridescence: 1.0,
        iridescenceIor: 1.38,
        iridescenceThicknessMinimum: 180,
        iridescenceThicknessMaximum: 520,
        flatShading: true,
      }),

      // -----------------------------------------------------------------------
      // Zone E Props & Architectural Luminaire Shells
      // -----------------------------------------------------------------------
      [MATERIAL_KEYS.bronzePlanter]: Materials.standard({
        baseColor: Materials.srgb([0.40, 0.29, 0.18, 1]),
        metallic: 0.84,
        roughness: 0.44,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [2, 2]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [2, 2]),
        normalScale: [0.40, 0.40],
      }),
      [MATERIAL_KEYS.copperTray]: Materials.standard({
        baseColor: Materials.srgb([0.89, 0.50, 0.33, 1]),
        metallic: 0.95,
        roughness: 0.24,
        metallicRoughnessTexture: tex(TEXTURE_REFS.brushedMetalOrm, [3, 3]),
        normalTexture: tex(TEXTURE_REFS.brushedMetalNormal, [3, 3]),
        normalScale: [0.30, 0.30],
      }),
      [MATERIAL_KEYS.fixtureHousing]: Materials.standard({
        baseColor: Materials.srgb([0.11, 0.12, 0.14, 1]),
        metallic: 0.72,
        roughness: 0.52,
      }),
      [MATERIAL_KEYS.fixtureAccent]: Materials.standard({
        baseColor: Materials.srgb([0.98, 0.85, 0.56, 1]),
        metallic: 0.1,
        roughness: 0.25,
        emissive: Materials.srgb([1.0, 0.76, 0.36]),
        emissiveIntensity: 1.35,
      }),
    }),
});
