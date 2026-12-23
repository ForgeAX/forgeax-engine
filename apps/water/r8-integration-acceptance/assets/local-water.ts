import { AssetGuid } from '@forgeax/engine/pack/source';
import type { TextureAsset, WaterAdvancedSimulationSource } from '@forgeax/engine/types';
import { WATER_R8_PACKAGE } from '../src/identity';

export const COAST_OCEAN_PHASE_TEXTURE_KEY = 'texture/ocean-phase';
export const COAST_OCEAN_PHASE_TEXTURE_GUID = AssetGuid.format(
  AssetGuid.derive(WATER_R8_PACKAGE, COAST_OCEAN_PHASE_TEXTURE_KEY),
);

export function coastOceanPhaseTexture(): TextureAsset {
  const noiseData = new Uint8Array(64 * 64 * 4);
  let seed = 0x51a7e29d;
  for (let i = 0; i < 64 * 64; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const value = seed >>> 24;
    noiseData.set([value, value, value, 255], i * 4);
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
    format: 'rgba8unorm',
    data: noiseData,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

export const coastLocalWaterRecipe = {
  kind: 'water-simulation-recipe',
  system: 'water-advanced',
  configurationVersion: 1,
  enabledFeatures: ['oceanPatch'],
  materialGuids: [],
  textureGuids: [COAST_OCEAN_PHASE_TEXTURE_GUID],
  oceanPatchConfig: {
    algorithm: 'ocean-spectrum-fft/2',
    noiseTextureGuid: COAST_OCEAN_PHASE_TEXTURE_GUID,
    fftResolution: 512,
    domainLengthM: 256,
    normalDomainSizeM: 20,
    gravityMPerSec2: 9.81,
    phillipsAmplitude: 0.0032,
    windAngleDegrees: 35,
    windSpeedMPerSec: 6.5,
    windAlignment: 2,
    timeScale: 1,
    slosh: 1,
    chopHack: 1.5,
    twiddle: 'positive',
    normalization: 'none',
    normalRtFormat: 'rgba16float',
    gridMesh: null,
  },
} as const satisfies WaterAdvancedSimulationSource & { kind: 'water-simulation-recipe' };

export const coastLocalWaterEditedRecipe = {
  ...coastLocalWaterRecipe,
  oceanPatchConfig: { ...coastLocalWaterRecipe.oceanPatchConfig, windSpeedMPerSec: 8.5 },
} as const satisfies WaterAdvancedSimulationSource & { kind: 'water-simulation-recipe' };
