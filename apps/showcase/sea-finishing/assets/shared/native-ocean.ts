import { cookGerstnerWaveSet, cookWaterAsset, type CookedGerstnerWaveSet, type WaterWaveSetSourceInput } from '@forgeax/engine/water';
import type { WaterWaveSetAsset } from '@forgeax/engine/types';
import { assetGuid, guidText } from './asset-refs.ts';
import { GameConfig } from './game-config.ts';
import { PACKAGE_IDS } from './package-ids.ts';

export const oceanGuid = (key: string) => assetGuid(PACKAGE_IDS.water, key);
export const oceanGuidText = (key: string) => guidText(oceanGuid(key));

export function oceanWaveScale(scale: number): number {
  const step = GameConfig.nativeOcean.wave_update_step;
  return Math.max(0, Math.round(scale / step) * step);
}

export function nativeOceanWaveSource(scale: number): WaterWaveSetSourceInput {
  const { seed, ...spectrum } = GameConfig.nativeOcean.spectrum;
  const strength = oceanWaveScale(scale);
  return {
    kind: 'water-wave-set',
    timeSource: 'scene-clock',
    waveSource: {
      kind: 'generated', seed,
      generatorId: 'gerstner-simple', generatorVersion: '1',
      generatorConfig: {
        ...spectrum,
        amplitudeMinM: spectrum.amplitudeMinM * strength,
        amplitudeMaxM: spectrum.amplitudeMaxM * strength,
        largeWaveSteepness: spectrum.largeWaveSteepness * strength,
        smallWaveSteepness: spectrum.smallWaveSteepness * strength,
      },
    },
  };
}

export function cookNativeOceanWaves(scale: number): WaterWaveSetAsset {
  const cooked = cookWaterAsset(nativeOceanWaveSource(scale)).unwrap();
  if (cooked.kind !== 'water-wave-set') throw new Error('Ocean spectrum must produce a WaveSet');
  return cooked;
}

// Rendering, rain and buoyancy use the same quantized spectrum. A weather
// transition revisits these strengths, so cook each one once per execution realm.
const spectra = new Map<number, { asset: WaterWaveSetAsset; cpu: CookedGerstnerWaveSet }>();
export function oceanSpectrum(scale: number) {
  const key = oceanWaveScale(scale);
  let spectrum = spectra.get(key);
  if (!spectrum) {
    const asset = cookNativeOceanWaves(key);
    spectrum = { asset, cpu: cookGerstnerWaveSet(asset) };
    spectra.set(key, spectrum);
  }
  return spectrum;
}

/** Fixed GPU uniform capacity of the rain contact shader. */
export const RAIN_WAVE_CAPACITY = 16;

export function rainOceanWaveValues(spectrum: CookedGerstnerWaveSet): Record<string, [number, number, number, number]> {
  const cooked = spectrum.waves;
  return Object.fromEntries(Array.from({ length: RAIN_WAVE_CAPACITY }, (_, index) => {
    const wave = cooked[index];
    return [`waterWave${index}`, wave ? [...wave.waveVectorXZ, wave.amplitudeM, wave.waveSpeedRadPerSec] : [0, 0, 0, 0]];
  }));
}
