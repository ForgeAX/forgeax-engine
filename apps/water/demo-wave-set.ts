import type { WaterWaveSetSource } from '@forgeax/engine/types';
import {
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
} from '@forgeax/engine/water';

export function demoWaveSetSource(seed = 731): WaterWaveSetSource {
  return {
    kind: 'water-wave-set',
    waveSource: {
      kind: 'generated',
      seed,
      generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
      generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
      generatorConfig: {
        count: 5,
        randomness: 0.45,
        wavelengthMinM: 7,
        wavelengthMaxM: 24,
        wavelengthFalloff: 1,
        amplitudeMinM: 0.12,
        amplitudeMaxM: 0.42,
        amplitudeFalloff: 1,
        windAngleDegrees: 28,
        directionAngularSpreadDegrees: 35,
        largeWaveSteepness: 0.12,
        smallWaveSteepness: 0.04,
        steepnessFalloff: 1,
      },
    },
    maxWaveHeightM: 3,
    timeSource: 'scene-clock',
  };
}
