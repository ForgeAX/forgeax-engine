import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import {
  ok,
  type GeneratedTextureDescriptor,
  type SamplerAsset,
} from '@forgeax/engine/types';
import {
  LF_PACKAGE_IDS,
  LF_SAMPLER_KEYS,
  LF_TEXTURE_GENERATOR_NAMES,
  LF_TEXTURE_KEYS,
} from './identity.ts';
import {
  buildCookieVignetteTexture,
  buildPedestalIesProfile,
} from './light-function-textures.ts';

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

function lfProceduralTextureGenerator(
  name: string,
  outputName: string,
  descriptor: GeneratedTextureDescriptor,
  fragmentEntry: string,
) {
  return gpuTextureOutputs(LF_PACKAGE_IDS.textures, name, {
    values: {},
    inputs: {},
    transient: {},
    outputs: { [outputName]: descriptor },
    passes: [
      {
        kind: 'raster',
        program: { module: 'courtyard::lf_procedural_textures', fragmentEntry },
        reads: {},
        writes: [outputName],
      },
    ],
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: LF_PACKAGE_IDS.textures,
  name: 'Light Function / Samplers & Procedural GPU Textures',
  build: () =>
    ok({
      [LF_SAMPLER_KEYS.clampLinear]: {
        kind: 'sampler',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        addressModeW: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 1,
      } satisfies SamplerAsset,
      [LF_SAMPLER_KEYS.repeatLinear]: {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        addressModeW: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 1,
      } satisfies SamplerAsset,
      [LF_SAMPLER_KEYS.curveLut]: {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
        maxAnisotropy: 1,
      } satisfies SamplerAsset,

      // Light Function GPU Procedural Sub-Assets (2D / Cube / 256x4 rgba16float Curve LUT / 32^3 3D Noise)
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.radialFan,
        'pattern',
        srgbOutput(512),
        'radialFan',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.clouds,
        'density',
        linearOutput(512),
        'clouds',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.blinds,
        'pattern',
        srgbOutput(512),
        'blinds',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.orthogonalGrid,
        'pattern',
        srgbOutput(512),
        'orthogonalGrid',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.cubeLantern,
        'cube',
        {
          shape: { viewDimension: 'cube', extent: { width: 256, height: 256, layers: 6 } },
          format: 'rgba8unorm-srgb',
          colorSpace: 'srgb',
          mips: { kind: 'none' },
        },
        'cubeLantern',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.curveLut,
        'lut',
        {
          shape: { viewDimension: '2d', extent: { width: 256, height: 4 } },
          format: 'rgba16float',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
        'curveLut',
      ),
      ...lfProceduralTextureGenerator(
        LF_TEXTURE_GENERATOR_NAMES.noise3d,
        'volume',
        {
          shape: { viewDimension: '3d', extent: { width: 32, height: 32, depth: 32 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
        'noise3d',
      ),

      // SpotLight modifier assets (IesProfileAsset + SpotLight.cookie TextureAsset)
      [LF_TEXTURE_KEYS.iesPedestal]: buildPedestalIesProfile(),
      [LF_TEXTURE_KEYS.cookieVignette]: buildCookieVignetteTexture(256),
    }),
});
