import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { cookWaterAsset } from '@forgeax/engine/water';
import { WATER_R0_RECIPE_PACKAGE_NAMESPACE } from '../src/surface-standard-evidence-identity';

const packageId = WATER_R0_RECIPE_PACKAGE_NAMESPACE;
const calm = cookWaterAsset({
  kind: 'water-wave-set',
  waveSource: {
    kind: 'predefined',
    waves: [
      { directionXZ: [1, 0], wavelengthM: 8, amplitudeM: 0.25, steepness: 0.2 },
      { directionXZ: [0.8, 0.6], wavelengthM: 4, amplitudeM: 0.1, steepness: 0.1 },
    ],
  },
  maxWaveHeightM: 0.35,
  timeSource: 'scene-clock',
}).unwrap();
const windy = cookWaterAsset({
  kind: 'water-wave-set',
  waveSource: {
    kind: 'predefined',
    waves: [
      { directionXZ: [0, 1], wavelengthM: 14, amplitudeM: 0.8, steepness: 0.55 },
      { directionXZ: [-0.6, 0.8], wavelengthM: 7, amplitudeM: 0.3, steepness: 0.3 },
    ],
  },
  maxWaveHeightM: 1.1,
  timeSource: 'fixed-step',
}).unwrap();

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  name: 'Water R0 wave recipes',
  build: () =>
    ok({
      'water/wave-set/calm': calm,
      'water/wave-set/windy': windy,
    }),
});
