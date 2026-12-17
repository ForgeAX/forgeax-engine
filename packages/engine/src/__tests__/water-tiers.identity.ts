// Identity and recipe of the cooked water pack the execution-tier test authors from.

import { EngineContent } from '@forgeax/engine-content';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { WaterFluidSimulationSource } from '@forgeax/engine-types';

export const waterTiersPackage = definePackageId('019a0000-0000-7000-8000-000000000722');
export const waterTiersGuid = (key: string) =>
  AssetGuid.format(AssetGuid.derive(waterTiersPackage, key));

/** A constant-depth ripple basin on a 64 cell grid over 24 m. */
export function waterTiersRecipe(): WaterFluidSimulationSource & {
  kind: 'water-simulation-recipe';
} {
  const color = (
    channels: 'ripple-height-m' | 'normal-xz-height-m' | 'height-foam-mask' | 'wave-foam' | 'foam',
    clear: readonly [number, number, number, number],
    address: 'repeat' | 'clamp-to-edge' = 'clamp-to-edge',
  ) => ({
    format: 'rgba16float' as const,
    filter: 'linear' as const,
    address,
    origin: 'top-left' as const,
    channels,
    clear,
  });
  return {
    kind: 'water-simulation-recipe',
    system: 'fluid-simulation',
    configurationVersion: 2,
    solverMode: 'ripple',
    terrainMode: 'constant-depth',
    resolution: [64, 64],
    virtualFps: 90,
    maxStepsPerFrame: 5,
    gridExtentM: [24, 24],
    waveFoam: { resolution: 64, gridExtentM: 24 },
    maxImpulses: 256,
    impulseNoiseGuid: EngineContent.water.textures['impulse-noise'],
    targets: {
      height: color('ripple-height-m', [0, 0, 0, 1]),
      velocity: {
        format: 'rg32float',
        filter: 'linear',
        address: 'clamp-to-edge',
        origin: 'top-left',
        channels: 'velocity-xz-m/s',
        clear: [0, 0, 0, 1],
      },
      normalHeight: color('normal-xz-height-m', [0, 0, 0, 1]),
      forces: color('height-foam-mask', [0, 0, 0, 1], 'clamp-to-edge'),
      velocityForces: {
        format: 'rg16float',
        filter: 'linear',
        address: 'clamp-to-edge',
        origin: 'top-left',
        channels: 'velocity-xz-m/s',
        clear: [0, 0, 0, 1],
      },
      wave: color('wave-foam', [0, 0, 0, 1]),
      foam: color('foam', [0, 0, 0, 1]),
    },
    injectionLimits: {
      heightDeltaM: { encodedRange: [-2, 2], unit: 'm' },
      foamStrength: { encodedRange: [0, 4], unit: 'unitless' },
    },
    parameters: {
      travelSpeed: 0.95,
      rippleDamping: 0.012,
      rippleFoamDamping: 0.998,
      rippleFoamErasure: 0.1,
      fluidDampingPerSecond: 0.12,
      gravityMPerSecSquared: 9.8,
      shallowEdgeLengthM: 0.001,
      shallowFadingBackPerSecond: 0.25,
      terrainUseWaterDepthOnly: 0,
      shallowFoamFadePerSecond: 2,
      shallowFoamInjection: 0.5,
      shallowVelocityForFoamMPerSecond: 1.28,
      shallowFoamSlopeMinimum: 0.5,
      shallowFoamSlopeRange: 0.05,
      shallowNormalHeightScale: 1,
      constantWaterDepthM: 2,
      evaporationMPerSecond: 0,
      maskThreshold: 0.5,
      normalHeightScale: 1,
      normalDefaultDepthM: 0,
      normalFoamAmount: 0,
      normalFoamHeightScale: 0,
      normalEdgeFalloff: 0.2,
      waveNormalAmount: 10,
      waveNormalBias: 0,
      waveMinimumHeightM: 0.48,
      waveHeightDivisorM: 0.48,
      waveEdgeFalloff: 0.2,
      waveTimeBiasSeconds: 0,
      foamFadePerFrame: 0,
      foamDiffusion: 0.5,
      foamEdgeFalloff: 0.2,
      foamWetPerMeter: 2,
      foamWetFadePerFrame: 0.001,
      foamToneMapDensity: 0.1,
    },
    shallowFoamEnabled: true,
    foamEnabled: true,
    materialGuids: [],
    textureGuids: [],
  };
}
