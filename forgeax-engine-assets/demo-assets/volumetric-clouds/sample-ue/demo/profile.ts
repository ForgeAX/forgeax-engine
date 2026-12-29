import { DEFAULT_STANDARD_PROFILE, type RenderProfile } from '@forgeax/engine/render';

export interface CloudDemoProfileOptions {
  readonly resolutionScale?: number;
  readonly scalabilityLevel?: number;
}

/**
 * Builds the Standard RenderProfile for CloudDemo X0-X5 presets.
 * - `scalabilityLevel = 0` (X0/X1/X2/X5): disables AO and SSR to match UE5 `sg.* 0`.
 * - X3 requests irradiance field GI and screen-space reflections.
 * - X4 requests screen probes and Lumen reflections. Runtime inspection reports device fallback.
 */
export function buildCloudDemoStandardProfile(
  options: CloudDemoProfileOptions = {},
): RenderProfile {
  const sg = options.scalabilityLevel ?? 0;
  const resScale = options.resolutionScale ?? 0.67;

  return Object.freeze({
    ...DEFAULT_STANDARD_PROFILE,
    // BaseScalability.ini:856,887,918 and SkyLightingDiffuseShared.ush:131.
    atmosphere: {
      aerialPerspectiveQuality: 'fast' as const,
      sampleCountMaxPerSlice: sg >= 2 ? 2 : 1,
      skyAtmosphereAffectsHeightFog: true,
      diffuseIrradiance: 'sh' as const,
    },
    // UE 5.10 BaseScalability.ini and the recorded X3/X4 GPU pass lists.
    gi:
      sg === 0
        ? { mode: 'off' as const }
        : {
            mode: 'lumen-hwrt' as const,
            gather: sg === 1 ? ('irradiance-field' as const) : ('screen-probe' as const),
            reflectionsEnabled: sg === 2,
            reflectionsDownsampleFactor: 2 as const,
          },
    contactShadows: sg >= 1,
    ambientOcclusion: Object.freeze({
      enabled: sg >= 1,
      method: 'ssao' as const,
    }),
    quality: Object.freeze({
      resolutionScale: resScale,
      // No device cap on the CloudDemo component multipliers (RenderQualityBudgets).
      cloudSampleScale: 1,
      cloudShadowSamples: 0,
      shadowMapSize: sg >= 1 ? 2048 : 512,
      shadowCascades: sg >= 1 ? 3 : 1,
      ambientOcclusion: Object.freeze({
        quality: sg >= 2 ? ('high' as const) : ('medium' as const),
        resolutionScale: 1,
      }),
      ssr: Object.freeze({
        quality: sg >= 2 ? ('high' as const) : ('low' as const),
        resolutionScale: sg >= 2 ? (1 as const) : (0.5 as const),
        hizIterations: sg >= 2 ? 64 : 16,
        linearIterations: sg >= 2 ? 256 : 32,
        refineSteps: sg >= 2 ? 4 : 1,
      }),
      renderPipelineCapacity: 3 as const,
    }),
  });
}
