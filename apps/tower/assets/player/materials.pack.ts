import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import {
  ok,
  type AssetGuid,
  type GeneratedTextureDescriptor,
  type MaterialRenderState,
  type MaterialRootAsset,
  type SamplerAsset,
} from '@forgeax/engine/types';
import {
  KIT_PACKAGE_IDS,
  KIT_SHADER_MODULES,
  kitAssetGuid,
} from './contracts/package-guids.ts';

interface PbrTextureSet {
  readonly albedo: AssetGuid;
  readonly normal: AssetGuid;
  readonly metallicRoughness: AssetGuid;
  readonly occlusion: AssetGuid;
}

function shape2d(size: number) {
  return { viewDimension: '2d' as const, extent: { width: size, height: size } } as const;
}

function srgbOutput(size: number): GeneratedTextureDescriptor {
  return {
    shape: shape2d(size),
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
  };
}

function linearOutput(size: number): GeneratedTextureDescriptor {
  return {
    shape: shape2d(size),
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
  };
}

function pbrTextureSet(name: string): PbrTextureSet {
  return {
    albedo: kitAssetGuid(KIT_PACKAGE_IDS.materials, `gpu-texture/${name}/albedo`),
    normal: kitAssetGuid(KIT_PACKAGE_IDS.materials, `gpu-texture/${name}/normal`),
    metallicRoughness: kitAssetGuid(
      KIT_PACKAGE_IDS.materials,
      `gpu-texture/${name}/metallic-roughness`,
    ),
    occlusion: kitAssetGuid(KIT_PACKAGE_IDS.materials, `gpu-texture/${name}/occlusion`),
  };
}

function pbrGenerator(
  name: string,
  size: number,
  module: string,
  fragmentEntry: string,
  values: Readonly<Record<string, number | readonly number[]>>,
) {
  return gpuTextureOutputs(KIT_PACKAGE_IDS.materials, name, {
    values,
    inputs: {},
    transient: {},
    outputs: {
      albedo: srgbOutput(size),
      normal: linearOutput(size),
      'metallic-roughness': linearOutput(size),
      occlusion: linearOutput(size),
    },
    passes: [
      {
        kind: 'raster',
        program: { module, fragmentEntry },
        reads: {},
        writes: ['albedo', 'normal', 'metallic-roughness', 'occlusion'],
      },
    ],
  });
}

interface StandardPbrOptions {
  readonly baseColor?: readonly [number, number, number, number];
  readonly metallic: number;
  readonly roughness: number;
  readonly normalScale: readonly [number, number];
  readonly occlusionStrength: number;
  readonly renderState?: MaterialRenderState;
}

function buildPbrMaterial(
  textures: PbrTextureSet,
  sampler: AssetGuid,
  options: StandardPbrOptions,
): MaterialRootAsset {
  return Materials.standard({
    baseColor: options.baseColor ?? [1, 1, 1, 1],
    baseColorTexture: { texture: textures.albedo, sampler },
    normalTexture: { texture: textures.normal, sampler },
    normalScale: options.normalScale,
    metallicRoughnessTexture: { texture: textures.metallicRoughness, sampler },
    occlusionTexture: { texture: textures.occlusion, sampler },
    occlusionStrength: options.occlusionStrength,
    metallic: options.metallic,
    roughness: options.roughness,
    ...(options.renderState === undefined ? {} : { renderState: options.renderState }),
  });
}

const REPEAT_SAMPLER = kitAssetGuid(KIT_PACKAGE_IDS.materials, 'sampler/souls-repeat');
const CLAMP_SAMPLER = kitAssetGuid(KIT_PACKAGE_IDS.materials, 'sampler/souls-clamp');

const TEX_KNIGHT_ARMOR = pbrTextureSet('souls-knight-armor');
const TEX_KNIGHT_TRIM = pbrTextureSet('souls-knight-trim');
const TEX_KNIGHT_LEATHER = pbrTextureSet('souls-knight-leather');
const TEX_KNIGHT_CLOAK = pbrTextureSet('souls-knight-cloak');
const TEX_SWORD_STEEL = pbrTextureSet('souls-greatsword-steel');
const TEX_DUMMY_WOOD = pbrTextureSet('souls-dummy-wood');

export default definePack({
  schemaVersion: '2.0.0',
  packageId: KIT_PACKAGE_IDS.materials,
  name: 'Souls Greatsword Player / Procedural PBR Materials',
  build: () =>
    ok({
      'sampler/souls-repeat': {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      } satisfies SamplerAsset,

      'sampler/souls-clamp': {
        kind: 'sampler',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      } satisfies SamplerAsset,

      // Procedural GPU PBR texture sets (512x512, fast cook & clean specular response).
      ...pbrGenerator(
        'souls-knight-armor',
        512,
        KIT_SHADER_MODULES.knightArmor,
        'knightArmorSurface',
        { normalStrength: 5.8, wearAmount: 0.62 },
      ),

      ...pbrGenerator(
        'souls-knight-trim',
        512,
        KIT_SHADER_MODULES.knightArmor,
        'knightTrimSurface',
        { normalStrength: 5.2, wearAmount: 0.65 },
      ),

      ...pbrGenerator(
        'souls-knight-leather',
        512,
        KIT_SHADER_MODULES.knightArmor,
        'knightLeatherSurface',
        { normalStrength: 5.5, wearAmount: 0.7 },
      ),

      ...pbrGenerator(
        'souls-knight-cloak',
        512,
        KIT_SHADER_MODULES.knightCloak,
        'knightCloakSurface',
        { normalStrength: 4.8, frayAmount: 0.66 },
      ),

      ...pbrGenerator(
        'souls-greatsword-steel',
        512,
        KIT_SHADER_MODULES.greatswordSteel,
        'greatswordSteelSurface',
        { normalStrength: 3.4, battleWear: 0.62 },
      ),

      ...pbrGenerator(
        'souls-dummy-wood',
        512,
        KIT_SHADER_MODULES.knightArmor,
        'dummyWoodSurface',
        { normalStrength: 6.4, wearAmount: 0.65 },
      ),

      // Standard PBR MaterialAssets matching KIT_MATERIAL_GUIDS.
      'material/souls-knight-armor': buildPbrMaterial(TEX_KNIGHT_ARMOR, REPEAT_SAMPLER, {
        baseColor: [1.32, 1.38, 1.50, 1],
        metallic: 0.58,
        roughness: 0.36,
        normalScale: [1.15, 1.15],
        occlusionStrength: 0.65,
      }),

      'material/souls-knight-trim': buildPbrMaterial(TEX_KNIGHT_TRIM, REPEAT_SAMPLER, {
        baseColor: [1.24, 1.22, 1.16, 1],
        metallic: 0.82,
        roughness: 0.35,
        normalScale: [1.1, 1.1],
        occlusionStrength: 0.70,
      }),

      'material/souls-knight-cloak': buildPbrMaterial(TEX_KNIGHT_CLOAK, CLAMP_SAMPLER, {
        baseColor: [1.36, 1.26, 1.30, 1],
        metallic: 0.04,
        roughness: 0.76,
        normalScale: [1.2, 1.2],
        occlusionStrength: 0.64,
        renderState: { cullMode: 'none' },
      }),

      'material/souls-knight-leather': buildPbrMaterial(TEX_KNIGHT_LEATHER, REPEAT_SAMPLER, {
        baseColor: [1.28, 1.24, 1.26, 1],
        metallic: 0.05,
        roughness: 0.70,
        normalScale: [1.2, 1.2],
        occlusionStrength: 0.70,
      }),

      'material/souls-sword-blade': buildPbrMaterial(TEX_SWORD_STEEL, REPEAT_SAMPLER, {
        metallic: 0.94,
        roughness: 0.24,
        normalScale: [0.85, 0.85],
        occlusionStrength: 0.78,
      }),

      'material/souls-sword-guard': buildPbrMaterial(TEX_KNIGHT_TRIM, REPEAT_SAMPLER, {
        baseColor: [0.96, 0.92, 0.84, 1],
        metallic: 0.88,
        roughness: 0.36,
        normalScale: [1.15, 1.15],
        occlusionStrength: 0.88,
      }),

      'material/souls-sword-grip': buildPbrMaterial(TEX_KNIGHT_LEATHER, REPEAT_SAMPLER, {
        baseColor: [0.9, 0.74, 0.62, 1],
        metallic: 0.04,
        roughness: 0.76,
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.9,
      }),

      'material/souls-dummy-iron': buildPbrMaterial(TEX_KNIGHT_ARMOR, REPEAT_SAMPLER, {
        baseColor: [1.28, 1.32, 1.40, 1],
        metallic: 0.54,
        roughness: 0.42,
        normalScale: [1.2, 1.2],
        occlusionStrength: 0.68,
      }),

      'material/souls-dummy-wood': buildPbrMaterial(TEX_DUMMY_WOOD, REPEAT_SAMPLER, {
        baseColor: [1.55, 1.48, 1.42, 1],
        metallic: 0.02,
        roughness: 0.74,
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.68,
      }),
    }),
});
