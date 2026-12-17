import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import {
  ok,
  type GeneratedTextureDescriptor,
  type SamplerAsset,
  type TextureGenerationRasterPass,
} from '@forgeax/engine/types';
import {
  PACKAGE_IDS,
  SAMPLER_KEYS,
  TEXTURE_GENERATOR_NAMES,
} from '../shared/asset-refs.ts';
import { EXTRA_TEXTURE_GENERATOR_NAMES } from './extra-texture-refs.ts';

const shape2d = (size: number) =>
  ({ viewDimension: '2d' as const, extent: { width: size, height: size } }) as const;

const srgbOutput = (size: number): GeneratedTextureDescriptor => ({
  shape: shape2d(size),
  format: 'rgba8unorm-srgb',
  colorSpace: 'srgb',
  mips: { kind: 'generate' },
});

const linearOutput = (size: number): GeneratedTextureDescriptor => ({
  shape: shape2d(size),
  format: 'rgba8unorm',
  colorSpace: 'linear',
  mips: { kind: 'generate' },
});

const heightTransient = (size: number) => ({
  shape: shape2d(size),
  format: 'r32float' as const,
});

const heightToNormalPass: TextureGenerationRasterPass = {
  kind: 'raster',
  program: { module: 'courtyard::height_to_normal', fragmentEntry: 'heightToNormal' },
  reads: { heightField: { kind: 'local', name: 'height' } },
  writes: ['normal'],
};

function pbrSurfaceGenerator(
  name: string,
  size: number,
  module: string,
  fragmentEntry: string,
  values: Readonly<Record<string, number | readonly number[]>>,
) {
  return gpuTextureOutputs(PACKAGE_IDS.textures, name, {
    values,
    inputs: {},
    transient: { height: heightTransient(size) },
    outputs: {
      albedo: srgbOutput(size),
      orm: linearOutput(size),
      normal: linearOutput(size),
    },
    passes: [
      {
        kind: 'raster',
        program: { module, fragmentEntry },
        reads: {},
        writes: ['albedo', 'orm', 'height'],
      },
      heightToNormalPass,
    ],
  });
}

function heightNormalGenerator(
  name: string,
  size: number,
  module: string,
  fragmentEntry: string,
  values: Readonly<Record<string, number | readonly number[]>>,
) {
  return gpuTextureOutputs(PACKAGE_IDS.textures, name, {
    values,
    inputs: {},
    transient: { height: heightTransient(size) },
    outputs: {
      normal: linearOutput(size),
    },
    passes: [
      {
        kind: 'raster',
        program: { module, fragmentEntry },
        reads: {},
        writes: ['height'],
      },
      heightToNormalPass,
    ],
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.textures,
  name: 'Courtyard / Procedural GPU Surface Textures',
  build: () =>
    ok({
      // Architectural anisotropic repeat sampler
      [SAMPLER_KEYS.repeatAniso]: {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      } satisfies SamplerAsset,

      // Zone A — Hero Architectural PBR Textures
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.redBrick,
        512,
        'courtyard::brick_wall_texture',
        'brickSurface',
        { mortarWidth: 0.045, brickCols: 4, brickRows: 8, normalStrength: 3.4 },
      ),
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.woodDeck,
        512,
        'courtyard::wood_deck_texture',
        'woodDeckSurface',
        { plankCount: 6, seamWidth: 0.022, normalStrength: 2.6 },
      ),
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.poolMosaic,
        512,
        'courtyard::pool_mosaic_texture',
        'poolMosaicSurface',
        { tileCount: 16, groutWidth: 0.042, normalStrength: 2.8 },
      ),
      ...heightNormalGenerator(
        TEXTURE_GENERATOR_NAMES.waterRipple,
        512,
        'courtyard::water_ripple_texture',
        'waterRippleHeight',
        { normalStrength: 2.2 },
      ),

      // Courtyard Stone / Granite / Marble / Plaster
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.slatePaving,
        512,
        'courtyard::stone_surfaces_texture',
        'slatePaving',
        { normalStrength: 2.4, detailScale: 1 },
      ),
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.graniteStone,
        512,
        'courtyard::stone_surfaces_texture',
        'limestoneGranite',
        { normalStrength: 1.8, detailScale: 1 },
      ),
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.veinedMarble,
        512,
        'courtyard::stone_surfaces_texture',
        'veinedMarble',
        { normalStrength: 1.1, detailScale: 1 },
      ),
      ...pbrSurfaceGenerator(
        TEXTURE_GENERATOR_NAMES.galleryPlaster,
        512,
        'courtyard::stone_surfaces_texture',
        'galleryPlaster',
        { normalStrength: 1.4, detailScale: 1 },
      ),

      // Brushed Metal (albedo kept transient; publishes normal + orm matching TEXTURE_KEYS)
      ...gpuTextureOutputs(PACKAGE_IDS.textures, TEXTURE_GENERATOR_NAMES.brushedMetal, {
        values: { normalStrength: 1.6, detailScale: 1 },
        inputs: {},
        transient: {
          albedo: { shape: shape2d(512), format: 'rgba8unorm-srgb' },
          height: heightTransient(512),
        },
        outputs: {
          orm: linearOutput(512),
          normal: linearOutput(512),
        },
        passes: [
          {
            kind: 'raster',
            program: { module: 'courtyard::metal_and_props_texture', fragmentEntry: 'brushedMetal' },
            reads: {},
            writes: ['albedo', 'orm', 'height'],
          },
          heightToNormalPass,
        ],
      }),

      // Additional Hero Prop & Optical Medium Procedural GPU Textures
      ...pbrSurfaceGenerator(
        EXTRA_TEXTURE_GENERATOR_NAMES.gardenRock,
        512,
        'courtyard::stone_surfaces_texture',
        'gardenRock',
        { normalStrength: 3.2, detailScale: 1 },
      ),
      ...pbrSurfaceGenerator(
        EXTRA_TEXTURE_GENERATOR_NAMES.terracottaCeramic,
        512,
        'courtyard::metal_and_props_texture',
        'terracottaCeramic',
        { normalStrength: 1.9, detailScale: 1 },
      ),
      ...heightNormalGenerator(
        EXTRA_TEXTURE_GENERATOR_NAMES.frostedGlass,
        512,
        'courtyard::metal_and_props_texture',
        'frostedGlassHeight',
        { normalStrength: 1.35, detailScale: 1 },
      ),
      ...gpuTextureOutputs(PACKAGE_IDS.textures, EXTRA_TEXTURE_GENERATOR_NAMES.jadeVeins, {
        values: { normalStrength: 1.15, detailScale: 1 },
        inputs: {},
        transient: { height: heightTransient(512) },
        outputs: {
          albedo: srgbOutput(512),
          normal: linearOutput(512),
        },
        passes: [
          {
            kind: 'raster',
            program: { module: 'courtyard::metal_and_props_texture', fragmentEntry: 'jadeVeins' },
            reads: {},
            writes: ['albedo', 'height'],
          },
          heightToNormalPass,
        ],
      }),
    }),
});
