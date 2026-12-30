import {
  type ClusterLodCpuSelectionMode,
  type ClusterLodGpuTraversalMode,
  type ClusterLodMotionHistoryMode,
  DEFAULT_LIGHT_SHAFTS_PROFILE,
  type KernelStandardLightShaftsProfile,
} from '@forgeax/engine-shader/kernel-frame';
import type { RenderPipelineAsset } from '@forgeax/engine-types';
import { type AmbientOcclusionSettings, DEFAULT_AMBIENT_OCCLUSION_METHOD } from './ssao-config.js';
export type RenderExtent = Readonly<
  Record<
    'outputWidth' | 'outputHeight' | 'internalWidth' | 'internalHeight' | 'scale' | 'generation',
    number
  >
>;
export interface DynamicResolutionInspection {
  readonly status: 'fixed' | 'warming' | 'adaptive' | 'unavailable';
  readonly targetGpuMs: number;
  readonly gpuMs: number | undefined;
  readonly extent: RenderExtent | undefined;
}
export type StandardOutputContract = NonNullable<
  NonNullable<RenderPipelineAsset['config']>['outputContract']
>;
export function isStandardOutputContract(value: unknown): value is StandardOutputContract {
  return value === 'standard-output-v1' || value === 'standard-output-v2';
}
export type AutoExposureErrorCode = keyof AutoExposureErrorDetailByCode;
export type AutoExposureInvalidParameterDetail = Readonly<Record<'field' | 'expected', string>> & {
  readonly value: number;
};
export interface AutoExposureCapabilityUnavailableDetail {
  readonly capability: 'compute' | 'storage-buffer';
  readonly generation: number;
}
export type AutoExposureStaleGenerationDetail = Readonly<
  Record<'expectedGeneration' | 'actualGeneration', number>
>;
export interface AutoExposureStageFailedDetail {
  readonly stage: 'prepare' | 'record';
  readonly operation: string;
  readonly cause: unknown;
}
export type AutoExposureErrorDetailByCode = {
  'auto-exposure-invalid-parameter': AutoExposureInvalidParameterDetail;
  'auto-exposure-capability-unavailable': AutoExposureCapabilityUnavailableDetail;
  'auto-exposure-stale-generation': AutoExposureStaleGenerationDetail;
  'auto-exposure-stage-failed': AutoExposureStageFailedDetail;
};
export class AutoExposureInvalidParameterError extends Error {
  readonly code = 'auto-exposure-invalid-parameter' as const;
  readonly expected = ERROR_POLICY[this.code].expected;
  readonly hint = ERROR_POLICY[this.code].hint;
  constructor(readonly detail: AutoExposureInvalidParameterDetail) {
    super(`auto-exposure-invalid-parameter: ${detail.field}`);
    this.name = 'AutoExposureInvalidParameterError';
  }
}
export class AutoExposureCapabilityUnavailableError extends Error {
  readonly code = 'auto-exposure-capability-unavailable' as const;
  readonly expected = ERROR_POLICY[this.code].expected;
  readonly hint = ERROR_POLICY[this.code].hint;
  constructor(readonly detail: AutoExposureCapabilityUnavailableDetail) {
    super(`auto-exposure-capability-unavailable: ${detail.capability}`);
    this.name = 'AutoExposureCapabilityUnavailableError';
  }
}
export class AutoExposureStaleGenerationError extends Error {
  readonly code = 'auto-exposure-stale-generation' as const;
  readonly expected = ERROR_POLICY[this.code].expected;
  readonly hint = ERROR_POLICY[this.code].hint;
  constructor(readonly detail: AutoExposureStaleGenerationDetail) {
    super(
      `auto-exposure-stale-generation: ${detail.actualGeneration} != ${detail.expectedGeneration}`,
    );
    this.name = 'AutoExposureStaleGenerationError';
  }
}
export class AutoExposureStageFailedError extends Error {
  readonly code = 'auto-exposure-stage-failed' as const;
  readonly expected = ERROR_POLICY[this.code].expected;
  readonly hint = ERROR_POLICY[this.code].hint;
  constructor(readonly detail: AutoExposureStageFailedDetail) {
    super(`auto-exposure-stage-failed: ${detail.operation}`);
    this.name = 'AutoExposureStageFailedError';
  }
}
export type AutoExposureError =
  | AutoExposureInvalidParameterError
  | AutoExposureCapabilityUnavailableError
  | AutoExposureStaleGenerationError
  | AutoExposureStageFailedError;
const ERROR_POLICY: Readonly<
  Record<AutoExposureErrorCode, { readonly expected: string; readonly hint: string }>
> = {
  'auto-exposure-invalid-parameter': {
    expected: 'camera auto-exposure parameters are finite and within their declared ranges',
    hint: 'inspect the field and provide a finite value before rebuilding the camera output',
  },
  'auto-exposure-capability-unavailable': {
    expected: 'the auto-exposure stage has the required device capability',
    hint: 'use the authored fallback exposure or select a device with compute and storage buffers',
  },
  'auto-exposure-stale-generation': {
    expected: 'the prepared auto-exposure state matches the camera target generation',
    hint: 'discard stale prepared state and rebuild from the latest camera snapshot',
  },
  'auto-exposure-stage-failed': {
    expected: 'the auto-exposure stage completes its declared operation',
    hint: 'inspect the structured cause, preserve lastKnownGood, and retry the stage',
  },
};
export const STANDARD_PIPELINE_ID = 'forgeax::standard' as const;
export const STANDARD_MAX_LIGHT_COUNT = 1024;
export type StandardLightCount = number;
export function isStandardLightCount(value: unknown): value is StandardLightCount {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= STANDARD_MAX_LIGHT_COUNT
  );
}
export type StandardVolumetricFogQuality = 'low' | 'high';
export type StandardDynamicGiMode = 'screen-probe' | 'irradiance-field';
export type StandardDynamicGiLightingMode =
  | 'surface-cache'
  | 'hit-lighting-for-reflections'
  | 'hit-lighting';
export type StandardDynamicGi = {
  readonly [K in 'giIntensity' | 'reflectionsIntensity']?: number | undefined;
} & { readonly [K in 'maxDistance' | 'maxReflectionRoughness']?: number | undefined } & {
  readonly [K in 'temporalAlpha' | 'bounceFill' | 'aoRadius']?: number | undefined;
} & { readonly [K in 'aoIntensity' | 'skyIntensity']?: number | undefined } & {
  readonly mode: 'dynamic-gi';
  readonly gather?: StandardDynamicGiMode | undefined;
  readonly lightingMode?: StandardDynamicGiLightingMode | undefined;
  readonly surfaceCacheAtlasSize?: number | undefined;
  readonly surfaceCacheMaxCapturesPerFrame?: number | undefined;
  readonly surfaceCacheMaxLightsPerTile?: 1 | 2 | 4 | 8 | 16 | 32 | undefined;
  readonly radiosityEnabled?: boolean | undefined;
  readonly radiosityUpdateFactor?: number | undefined;
  readonly rcTraceBudget?: number | undefined;
  readonly reflectionsEnabled?: boolean | undefined;
  readonly secondaryReflectionsAllowed?: boolean | undefined;
  readonly reflectionsDownsampleFactor?: 1 | 2 | undefined;
  readonly spDownsampleFactor?: 8 | 16 | 32 | undefined;
  readonly spTracingOctahedronResolution?: 8 | 16 | undefined;
  readonly spNumAdaptiveProbes?: 4 | 8 | 16 | undefined;
  readonly rcProbeResolution?: 16 | 32 | undefined;
  readonly cardTexelDensityScale?: number | undefined;
  readonly cardMinResolution?: 2 | 4 | undefined;
  readonly cardMaxResolution?: 256 | 512 | undefined;
  readonly cardClipSphereRadius?: number | undefined;
  readonly directLightingUpdateFactor?: 32 | 64 | 128 | undefined;
  readonly radiosityProbeSpacing?: 4 | 8 | undefined;
  readonly radiosityHemisphereProbeResolution?: 3 | 4 | undefined;
  readonly shortRangeAoDownsampleFactor?: 1 | 2 | undefined;
  readonly shortRangeAoSliceCount?: 1 | 2 | undefined;
  readonly shortRangeAoBentNormal?: boolean | undefined;
  readonly shortRangeAoHardwareRayTracing?: boolean | undefined;
  readonly tvGridPixelSize?: 32 | 64 | 128 | undefined;
  readonly tvSpatialFilter?: boolean | undefined;
  readonly tvTraceFromVolume?: boolean | undefined;
  readonly tvRcGridRes?: 12 | 24 | undefined;
  readonly tvRcProbeResolution?: 8 | 16 | undefined;
  readonly tvRcTraceBudget?: number | undefined;
  readonly tvTracingOctRes?: 3 | 4 | undefined;
  readonly reflMaxRoughnessForFoliage?: number | undefined;
  readonly reflFrontLayerEnable?: boolean | undefined;
  readonly tlasBuildMode?: 'fast-build' | 'fast-trace' | undefined;
  readonly skeletalMeshCards?: boolean | undefined;
  readonly rtSkinningEnabled?: boolean | undefined;
  readonly maxDynamicBlasUpdatesPerFrame?: number | undefined;
  readonly raysPerProbe?: 1 | 2 | 3 | 4 | undefined;
  readonly maxReflectionBounces?: number | undefined;
  readonly cachedLightingPreExposureEv?: number | undefined;
  readonly skyColor?: readonly [number, number, number] | undefined;
  readonly farFieldEnabled?: boolean | undefined;
  readonly farFieldOcclusionOnly?: boolean | undefined;
  readonly farFieldMaxTraceDistance?: number | undefined;
  readonly farFieldBias?: number | undefined;
  readonly farFieldDitherScale?: number | undefined;
  readonly nearFieldSceneRadius?: number | undefined;
};
export type StandardGiProfile = { readonly mode: 'off' } | StandardDynamicGi;
export interface StandardVolumetricFogProfile {
  readonly quality: StandardVolumetricFogQuality;
  readonly depth: 48 | 64;
  readonly tileSize: 4 | 16;
}
export const STANDARD_POST_STAGE_NAMES = [
  'transparent-blend',
  'bloom',
  'output-transform',
  'fxaa',
  'post-effect',
  'present',
] as const;
export type StandardAtmosphereProfile = {
  readonly [K in 'aerialPerspectiveStartM' | 'aerialPerspectiveRangeM']?: number;
} & { readonly [K in 'traceSampleCountScale' | 'sampleCountMaxPerSlice']?: number } & {
  readonly aerialPerspectiveQuality?: 'fast' | 'rgb';
  /** Stable physical skies can use the submitted diffuse projection. */
  readonly diffuseIrradiance?: 'cube' | 'sh';
  readonly skyAtmosphereAffectsHeightFog?: boolean;
};

export type StandardLightShaftsProfile = KernelStandardLightShaftsProfile;

export function resolveLightShaftsProfile(
  input?: Partial<StandardLightShaftsProfile>,
): StandardLightShaftsProfile {
  return input === undefined
    ? DEFAULT_LIGHT_SHAFTS_PROFILE
    : { ...DEFAULT_LIGHT_SHAFTS_PROFILE, ...input };
}

export function validateLightShaftsProfile(
  input?: Partial<StandardLightShaftsProfile>,
): string | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return 'lightShafts must be an object';
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_LIGHT_SHAFTS_PROFILE, key)) return `Unknown lightShafts.${key}`;
  }
  const p = resolveLightShaftsProfile(input);
  if (typeof p.enabled !== 'boolean') return 'lightShafts.enabled must be boolean';
  for (const [field, min, max] of [
    ['downSampleFactor', 1, 8],
    ['blurPasses', 0, 6],
    ['numSamples', 4, 32],
    ['firstPassDistance', 0.01, 1],
  ] as const) {
    const value = p[field];
    const integer = field !== 'firstPassDistance';
    if (!(integer ? Number.isInteger(value) : Number.isFinite(value)) || value < min || value > max)
      return `lightShafts.${field} must be ${integer ? 'an integer' : 'finite'} in [${min}, ${max}]`;
  }
  return undefined;
}

export type StandardProfile = {
  readonly atmosphereLutModel?: 'desktop-lut';
  readonly featureReadOnlyDepthBatching?: boolean;
} & {
  readonly [K in 'directOutput' | 'roughRefraction']?: boolean;
} & {
  /** Auto follows view dependencies. Explicit booleans force eligible Forward views on or off. */
  readonly forwardPrepass?: import('@forgeax/engine-shader/kernel-frame').ForwardPrepassPolicy;
} & {
  readonly [K in 'featureReadOnlyDepthBatchDiagnostic' | 'contactShadows']?: boolean;
} & Readonly<Record<'pbr' | 'ibl', boolean>> & {
    readonly lightShafts?: Partial<StandardLightShaftsProfile> | undefined;
    readonly gbufferBatchOrderDiagnostic?:
      | { readonly order: 'near' | 'far'; readonly programDigests: readonly string[] }
      | undefined;
    readonly configurationRevision?: number;
    readonly visibleSurface?: boolean;
    readonly visibilityBuffer?: boolean;
    readonly clusterLod?:
      | boolean
      | {
          readonly enabled?: boolean;
          readonly targetPixelsPerEdge?: number;
          readonly shadowTargetPixelsPerEdge?: number;
          readonly maxShadowInstances?: number;
          readonly reuseShadowCuts?: boolean;
          readonly splitSelectionCut?: boolean | undefined;
          readonly profileSelection?: boolean | undefined;
          readonly pooledIndexBytesPerRow?: number | undefined;
          readonly shareTierIndexHeadroom?: boolean | undefined;
          readonly compactVisibleReferences?: boolean | undefined;
          readonly twoPassOcclusion?: boolean | undefined;
          readonly gpuTraversalMode?: ClusterLodGpuTraversalMode;
          readonly motionHistoryMode?: ClusterLodMotionHistoryMode;
          readonly cpuSelectionMode?: ClusterLodCpuSelectionMode;
          readonly outputCapacityOverride?: number;
        };
    readonly quality?: import('./quality.js').RenderQualityBudgets;
    readonly outputContract?: StandardOutputContract;
    readonly pipelineId: typeof STANDARD_PIPELINE_ID;
    readonly lightCount: StandardLightCount;
    readonly renderPath: 'forward' | 'deferred';
    readonly gbufferFormat?: 'default';
    readonly atmosphere?: StandardAtmosphereProfile | undefined;
    readonly deferredDirectionalShadowReceiver?: 'projected';
    readonly forwardDirectionalShadowReceiver?: 'screen';
    readonly forwardShadowViewFade?: true;
    readonly forwardShadowSpotFilter?: 'gather';
    readonly subsurfaceQuality?: 'low' | 'high';
    /** Default camera antialiasing code when Camera.antialias is ANTIALIAS_INHERIT (-1). */
    readonly defaultAntialias?: number | undefined;
    /** Opt-in WebGPU multi-level Virtual Shadow Map with a shared dirty-page cache, exclusive with directional CSM. */
    readonly virtualShadowMap?: boolean | import('../../core-index.js').VirtualShadowMapOptions;
    readonly gi?: StandardGiProfile | undefined;
    readonly ambientOcclusion: AmbientOcclusionSettings;
    readonly gpuOcclusion?: boolean | undefined;
    readonly volumetricFog?: StandardVolumetricFogProfile | undefined;
    readonly postStages: typeof STANDARD_POST_STAGE_NAMES;
  };
export const DEFAULT_STANDARD_PROFILE: StandardProfile = Object.freeze({
  lightShafts: DEFAULT_LIGHT_SHAFTS_PROFILE,
  forwardPrepass: true,
  directOutput: false,
  featureReadOnlyDepthBatching: true,
  roughRefraction: false,
  pipelineId: STANDARD_PIPELINE_ID,
  lightCount: STANDARD_MAX_LIGHT_COUNT,
  renderPath: 'forward',
  outputContract: 'standard-output-v2',
  pbr: true,
  ibl: true,
  contactShadows: true,
  ambientOcclusion: Object.freeze({ enabled: true, method: DEFAULT_AMBIENT_OCCLUSION_METHOD }),
  postStages: STANDARD_POST_STAGE_NAMES,
});
export const XR_MOBILE_FORWARD_PROFILE: StandardProfile = Object.freeze({
  forwardPrepass: false,
  directOutput: true,
  featureReadOnlyDepthBatching: false,
  roughRefraction: false,
  pipelineId: STANDARD_PIPELINE_ID,
  lightCount: 64,
  renderPath: 'forward',
  outputContract: 'standard-output-v2',
  pbr: true,
  ibl: true,
  contactShadows: false,
  gpuOcclusion: false,
  ambientOcclusion: Object.freeze({ enabled: false, method: DEFAULT_AMBIENT_OCCLUSION_METHOD }),
  postStages: STANDARD_POST_STAGE_NAMES,
});
export function resolveVolumetricFogProfile(
  profile: Pick<StandardProfile, 'volumetricFog'>,
): StandardVolumetricFogProfile {
  return profile.volumetricFog ?? { quality: 'high', depth: 64, tileSize: 4 };
}

export type EcsDynamicGiAutowireConfig =
  | boolean
  | (Omit<import('../../core-index.js').DynamicGiKernelFeatureOptions, 'historyPool'> & {
      readonly enabled?: boolean | undefined;
    });

const DYNAMIC_GI_FORWARDED_KEYS = [
  'lightingMode',
  'surfaceCacheAtlasSize',
  'surfaceCacheMaxCapturesPerFrame',
  'surfaceCacheMaxLightsPerTile',
  'radiosityEnabled',
  'radiosityUpdateFactor',
  'rcTraceBudget',
  'reflectionsEnabled',
  'secondaryReflectionsAllowed',
  'reflectionsDownsampleFactor',
  'spDownsampleFactor',
  'spTracingOctahedronResolution',
  'spNumAdaptiveProbes',
  'rcProbeResolution',
  'cardTexelDensityScale',
  'cardMinResolution',
  'cardMaxResolution',
  'cardClipSphereRadius',
  'directLightingUpdateFactor',
  'radiosityProbeSpacing',
  'radiosityHemisphereProbeResolution',
  'shortRangeAoDownsampleFactor',
  'shortRangeAoSliceCount',
  'shortRangeAoBentNormal',
  'shortRangeAoHardwareRayTracing',
  'tvGridPixelSize',
  'tvSpatialFilter',
  'tvTraceFromVolume',
  'tvRcGridRes',
  'tvRcProbeResolution',
  'tvRcTraceBudget',
  'tvTracingOctRes',
  'reflMaxRoughnessForFoliage',
  'reflFrontLayerEnable',
  'tlasBuildMode',
  'skeletalMeshCards',
  'rtSkinningEnabled',
  'maxDynamicBlasUpdatesPerFrame',
  'giIntensity',
  'reflectionsIntensity',
  'raysPerProbe',
  'maxReflectionRoughness',
  'maxReflectionBounces',
  'cachedLightingPreExposureEv',
  'temporalAlpha',
  'bounceFill',
  'aoRadius',
  'aoIntensity',
  'skyColor',
  'skyIntensity',
  'farFieldEnabled',
  'farFieldOcclusionOnly',
  'farFieldMaxTraceDistance',
  'farFieldBias',
  'farFieldDitherScale',
  'nearFieldSceneRadius',
] as const;

function pickDefinedDynamicGiFields(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of DYNAMIC_GI_FORWARDED_KEYS) {
    if (src[k] !== undefined) out[k] = src[k];
  }
  return out;
}

export function standardGiFromDynamicGiConfig(
  cfg: EcsDynamicGiAutowireConfig | undefined,
): StandardGiProfile | undefined {
  if (cfg === undefined) return undefined;
  if (cfg === false) return { mode: 'off' };
  if (cfg === true)
    return { mode: 'dynamic-gi', gather: 'screen-probe' } as unknown as StandardGiProfile;
  const c = cfg as unknown as Record<string, unknown>;
  if (c.enabled === false || c.giEnabled === false || c.mode === 'off') return { mode: 'off' };
  const md =
    typeof c.maxDistance === 'number'
      ? c.maxDistance
      : typeof c.maxTraceDistance === 'number'
        ? c.maxTraceDistance
        : undefined;
  return {
    mode: 'dynamic-gi',
    gather:
      (c.gather as StandardDynamicGiMode | undefined) ??
      (c.mode === 'irradiance-field' ? 'irradiance-field' : 'screen-probe'),
    ...pickDefinedDynamicGiFields(c),
    ...(md !== undefined ? { maxDistance: md } : {}),
  } as unknown as StandardGiProfile;
}

export function dynamicGiOptionsFromStandardGi(
  gi: StandardGiProfile | undefined,
): Omit<import('../../core-index.js').DynamicGiKernelFeatureOptions, 'historyPool'> | undefined {
  if (!gi || gi.mode === 'off') return undefined;
  const g = gi as unknown as Record<string, unknown>;
  const md =
    typeof g.maxDistance === 'number'
      ? g.maxDistance
      : typeof g.maxTraceDistance === 'number'
        ? g.maxTraceDistance
        : undefined;
  return {
    giEnabled: true,
    mode: gi.gather ?? 'screen-probe',
    ...pickDefinedDynamicGiFields(g),
    reflectionsEnabled: g.reflections !== false && g.reflectionsEnabled !== false,
    ...(md !== undefined ? { maxDistance: md } : {}),
  };
}
