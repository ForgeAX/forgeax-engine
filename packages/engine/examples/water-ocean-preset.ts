import type { WaterWaveSetSource } from '@forgeax/engine/types';
import {
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS,
  type WaterSurfaceNumericParameters,
} from '@forgeax/engine/water';

export const oceanWaves: WaterWaveSetSource = {
  kind: 'water-wave-set',
  waveSource: {
    kind: 'generated',
    seed: 1337,
    generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
    generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
    generatorConfig: {
      count: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.count,
      wavelengthMinM: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.wavelengthMinM,
      wavelengthMaxM: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.wavelengthMaxM,
      amplitudeMinM: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.amplitudeMinM,
      amplitudeMaxM: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.amplitudeMaxM,
      windAngleDegrees: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.windAngleDegrees,
      directionAngularSpreadDegrees:
        GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.directionAngularSpreadDegrees,
      smallWaveSteepness: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.smallWaveSteepness,
      largeWaveSteepness: GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.largeWaveSteepness,
    },
  },
};

export const oceanOpticalBase = {
  absorptionDistanceM: [0.1, 1.5, 3.5] as const,
  absorptionScale: 8.0,
  scatteringColor: [1, 1, 1] as const,
  scatteringScalePerM: 0.05,
  anisotropy: 0.1,
  colorScaleBehindWater: [1, 1, 1] as const,
  waterRoughness: 0.02,
  waterFresnelRoughness: 0.1,
  waterSpecular: 0.225,
  fresnelSpecular: 0.225,
} satisfies Partial<WaterSurfaceNumericParameters>;
