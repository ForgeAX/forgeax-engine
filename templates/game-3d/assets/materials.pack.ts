import { color } from '@forgeax/engine/math';
import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { assetGuid, PACKAGE_IDS } from './shared/asset-refs.ts';
import { ironSphereCenter, ironSphereRadius } from './shared/iron-sphere.ts';

// One repeat contains four 2 m cells. Ground UVs span the 2000 m box once.
const tileSize = 2;
const repeats = 2000 / (2 * tileSize);

// GPU generator uniforms are raw floats. Decode the artist's sRGB swatches
// once, before mixing the metals and oxides in linear light.
function linearSwatch(r: number, g: number, b: number) {
  return Array.from(color.srgbToLinear(color.create(), [r, g, b, 1]));
}

const ironMap = {
  shape: { viewDimension: '2d', extent: { width: 512, height: 256 } },
  mips: { kind: 'generate' },
} as const;

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.materials,
  name: 'Game 3D / Materials',
  build: () =>
    ok({
      ...gpuTextureOutputs(PACKAGE_IDS.materials, 'paving', {
        values: { tileColor: [0.55, 0.52, 0.46, 1], tileContrast: 0.22 },
        inputs: {},
        transient: {},
        outputs: {
          albedo: {
            shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
            format: 'rgba8unorm-srgb',
            colorSpace: 'srgb',
            mips: { kind: 'generate' },
          },
        },
        passes: [{
          kind: 'raster',
          program: { module: 'game_3d::paving_texture', fragmentEntry: 'paving' },
          reads: {},
          writes: ['albedo'],
        }],
      }),
      'sampler/paving': {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      },
      'material/standard-root': Materials.standard({
        baseColor: [1, 1, 1, 1],
        metallic: 0,
        roughness: 0.5,
      }),
      'material/ground': Materials.standard({
        // Each face has a constant vertex normal and the paving has no normal map.
        staticSwitches: { specularAa: false },
        baseColor: [1, 1, 1, 1],
        baseColorTexture: {
          texture: assetGuid(PACKAGE_IDS.materials, 'gpu-texture/paving/albedo'),
          sampler: assetGuid(PACKAGE_IDS.materials, 'sampler/paving'),
          coordinates: { transform: { scale: [repeats, repeats] } },
        },
        metallic: 0,
        roughness: 0.82,
      }),
      ...gpuTextureOutputs(PACKAGE_IDS.materials, 'rusted-iron', {
        values: {
          ironColor: linearSwatch(0.4, 0.45, 0.47),
          rustDark: linearSwatch(0.42, 0.085, 0.018),
          rustBright: linearSwatch(0.95, 0.34, 0.055),
          sphere: [...ironSphereCenter, ironSphereRadius],
          noiseScale: 1.85,
        },
        inputs: {},
        transient: {},
        outputs: {
          albedo: { ...ironMap, format: 'rgba8unorm-srgb', colorSpace: 'srgb' },
          orm: { ...ironMap, format: 'rgba8unorm', colorSpace: 'linear' },
        },
        passes: [{
          kind: 'raster',
          program: { module: 'game_3d::rusted_iron_texture', fragmentEntry: 'rustedIron' },
          reads: {},
          writes: ['albedo', 'orm'],
        }],
      }),
      'sampler/rusted-iron': {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
      },
      'material/rusted-iron': Materials.standard({
        baseColor: [1, 1, 1, 1],
        metallic: 1,
        roughness: 1,
        baseColorTexture: {
          texture: assetGuid(PACKAGE_IDS.materials, 'gpu-texture/rusted-iron/albedo'),
          sampler: assetGuid(PACKAGE_IDS.materials, 'sampler/rusted-iron'),
        },
        metallicRoughnessTexture: {
          texture: assetGuid(PACKAGE_IDS.materials, 'gpu-texture/rusted-iron/orm'),
          sampler: assetGuid(PACKAGE_IDS.materials, 'sampler/rusted-iron'),
        },
      }),
    }),
});
