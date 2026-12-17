import {
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  type WaterWaveSetSourceAsset,
} from '@forgeax/engine/water';

// 1) Multi-octave wind ocean waves (16 waves, sum(steepness) < 1.0)
export const oceanWaves: WaterWaveSetSourceAsset = {
  kind: 'water-wave-set',
  waveSource: {
    kind: 'generated',
    seed: 1337,
    generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
    generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
    generatorConfig: {
      count: 16,
      randomness: 0.8,
      wavelengthMinM: 1.3,
      wavelengthMaxM: 19,
      wavelengthFalloff: 2,
      amplitudeMinM: 0.006,
      amplitudeMaxM: 0.16,
      amplitudeFalloff: 2.5,
      windAngleDegrees: 35,
      directionAngularSpreadDegrees: 65,
      largeWaveSteepness: 0.0625,
      smallWaveSteepness: 0.03,
      steepnessFalloff: 1,
    },
  },
  depthMaskM: 0,
  maxWaveHeightM: 1.2,
  timeSource: 'scene-clock',
};

// 2) Shared optical base (place on root so directly joined bodies stay color-continuous)
export const oceanOpticalBase = {
  absorptionPerM: [0.26, 0.085, 0.045] as const,
  scatteringPerM: [0.005, 0.016, 0.028] as const,
  waterAlbedo: [0.85, 0.9, 0.93] as const,
  roughness: 0.12,
  fresnelRoughness: 0.2,
  specular: 0.23,
  normalTilingM: 3.3,
  normalStrength: 0.22,
  distantNormalStrength: 0.25,
  refractionPixelNormalStrength: 1.04,
};

// 3A) Path A (recommended): paired with a high-porosity cellular foam height + normal texture
export const porousFoamPreset = {
  foamAmount: 0.95,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.16, 0.17, 0.18] as const,
  foamScatteringPerM: [0.35, 0.38, 0.42] as const,
  foamPower: 0.55,
  foamBoost: 0.55,
  foamHeightBias: -0.22,
  foamContrast: 0.55,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.5,
  surfaceCrestFoamCompressionMinimum: 0.12,
  surfaceCrestFoamCompressionRange: 0.16,
  sceneDepthFoamAmount: 0.85,
  sceneDepthFoamWidthM: 0.85,
};

// 3B) Path B: paired with dense stock EngineContent.water.textures.foam
export const stockTextureFoamPreset = {
  foamAmount: 0.65,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.14, 0.15, 0.16] as const,
  foamScatteringPerM: [0.32, 0.35, 0.38] as const,
  foamPower: 0.95,
  foamBoost: 0.52,
  foamHeightBias: -0.48,
  foamContrast: 0.65,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.42,
  surfaceCrestFoamCompressionMinimum: 0.15,
  surfaceCrestFoamCompressionRange: 0.2,
  sceneDepthFoamAmount: 0.65,
  sceneDepthFoamWidthM: 0.55,
};
