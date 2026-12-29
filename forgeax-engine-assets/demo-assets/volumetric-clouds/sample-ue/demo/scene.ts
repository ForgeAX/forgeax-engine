import { BLOOM_ENABLED, TONEMAP_FILMIC, perspective } from '@forgeax/engine/render';
import type { ANTIALIAS_TSR, CAMERA_EXPOSURE_MODE_AUTO } from '@forgeax/engine/render';
import { ueCloudRefs } from '../assets/identity.ts';
import { atmosphereQuality, CLOUD_PRESETS, cloudRenderPolicy } from './presets.ts';
import { evaluateSunSkyPosition } from './time-of-day.ts';

/** UE5 standard `SkyAtmosphereComponent` default Rayleigh & Mie scattering coefficients (1/m). */
export const UE5_BASE_RAYLEIGH_SCATTERING = [5.802e-6, 13.558e-6, 33.1e-6] as const;
export const UE5_BASE_MIE_SCATTERING = 3.996e-6;
/** UE5 `SimBlank` noon `DirectionalLight.Intensity` (`120,000 lux` per CloudDemo Round4 log). */
export const UE5_BASE_DIR_LIGHT_INTENSITY = 120_000;
export const UE5_BASE_SKY_LIGHT_INTENSITY = 1.0;

export const cloudDemoHud = { $asset: '019a50a5-0000-7000-8000-000000000063' } as const;
export function cloudDemoConfig(scene: string) {
  return {
    scene: { $asset: scene },
    balanced: ueCloudRefs.balanced,
    compressed: ueCloudRefs.compressed,
  };
}

export function cloudDemoLens({
  fov,
  antialias,
  exposureMode,
}: {
  fov: number;
  antialias: typeof ANTIALIAS_TSR;
  exposureMode: typeof CAMERA_EXPOSURE_MODE_AUTO;
}) {
  return {
    Camera: {
      ...perspective({
        fov,
        aspect: 16 / 9,
        near: 0.1,
        far: 50_000,
      }),
      autoAspect: false,
      infiniteFarPlane: true,
      tonemap: TONEMAP_FILMIC,
      // Match UE's SDR reference display transform in PostProcessTonemap.cpp.
      outputGamma: 2.2,
      exposureMode,
      exposure: 1.0,
      // SceneView.cpp:209 and SimBlank.umap @40771: only MinEV100 is overridden.
      // Lens attenuation 0.78 gives unit white, so gain EV = -EV100 before bias.
      compensationEv: 1,
      rangeEv: [-20, -13.5],
      // Scene.cpp:457-459 and BaseScalability.ini:614 (BloomQuality 4, five stages).
      bloom: BLOOM_ENABLED,
      bloomGaussianTier: 0,
      bloomIntensity: 0.675,
      bloomThreshold: -1,
      rates: [3, 1],
      antialias,
      tsrQuality: 0,
    },
    // Scene.cpp:543, FPostProcessSettings::VignetteIntensity.
    LensEffects: { vignetteIntensity: 0, vignetteCosineFourth: true },
  };
}

export function cloudDemoSky() {
  const noonSun = evaluateSunSkyPosition(12.0);
  return {
    sun: {
      components: {
        Name: { value: 'SunSky_DirectionalLight' },
        DirectionalLight: {
          atmosphereSunLight: true,
          atmosphereSunLightIndex: 0,
          castCloudShadows: false,
          direction: [...noonSun.lightDirectionFx],
          color: [1, 1, 1],
          intensity: UE5_BASE_DIR_LIGHT_INTENSITY,
          castShadow: false,
          depthBias: 0.00001,
          shadowDistance: 120,
          shadowIntensity: 1.0,
        },
      },
    },
    skylight: {
      components: {
        Name: { value: 'SunSky_SkyLight' },
        // SimBlank SkyLightComponent world position (0, 0, 150 cm).
        Transform: { pos: [0, 1.5, 0] },
        // SunSky.uasset @366116, @366141: capture the sky below the horizon too.
        Skylight: {
          intensity: UE5_BASE_SKY_LIGHT_INTENSITY * 0.8,
          cloudResolutionDivider: 4,
          realTimeCapture: true,
          lowerHemisphereIsSolidColor: false,
          lowerHemisphereColor: [0, 0, 0],
        },
      },
    },
    atmosphere: {
      components: {
        Name: { value: 'SunSky_SkyAtmosphere' },
        Atmosphere: {
          planetRadius: 6_360_000,
          atmosphereHeight: 60_000,
          rayleighScattering: [...UE5_BASE_RAYLEIGH_SCATTERING],
          mieScattering: UE5_BASE_MIE_SCATTERING,
          // SkyAtmosphereComponent.cpp:113,142: sRGB 170 ground, 0.1 km start.
          groundAlbedo: [0.401978, 0.401978, 0.401978],
          aerialPerspectiveStart: 100,
          // DirectionalLightComponent.cpp:324: LightSourceAngle is a diameter in degrees.
          sunAngularRadius: (0.5357 * Math.PI) / 360,
          skyLuminanceFactor: [1, 1, 1],
          ...atmosphereQuality(0),
        },
        // SimBlank.umap @33953-34011, SceneCore.cpp:405 and HeightFogCommon.ush:208,392.
        // UE uses cm/1000 and exp2 twice (height integral and transmittance).
        Fog: {
          density: 0.0436 * 0.1 * Math.LN2 ** 2,
          heightFalloff: 0.2 * 0.1 * Math.LN2,
          maxOpacity: 0.616,
          // HeightFogCommon.ush:395: sky at infinity exceeds the 200 km cutoff.
          cutoffDistance: 200_000,
        },
      },
    },
    cloud: {
      components: {
        Name: { value: 'SunSky_VolumetricCloud' },
        VolumetricCloudLayer: {
          material: ueCloudRefs.material.$asset,
          materialInstance: ueCloudRefs.compressed.$asset,
          bottomMeters: 5_000,
          thicknessMeters: 10_000,
          entryLimitMeters: 350_000,
          traceLimitMeters: 50_000,
          viewSampleCountScale: 1.05,
          shadowViewSampleCountScale: 0.4,
          reflectionViewSampleCountScale: 0.5,
          shadowReflectionViewSampleCountScale: 0.5,
          stopTransmittance: 0.005,
          visibleInRealTimeSkyCaptures: true,
        },
        VolumetricCloudRendering: {
          ...cloudRenderPolicy(CLOUD_PRESETS[2]),
          blueNoise: ueCloudRefs.blueNoise.$asset,
        },
      },
    },
  };
}
