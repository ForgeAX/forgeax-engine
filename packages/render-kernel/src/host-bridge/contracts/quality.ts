import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_TSR,
} from './camera-and-components.js';
import type { RenderProfile } from './color-space.js';
import { assertTextureMipSkip } from './device-resource-types.js';
import type { SsaoParameterConfig } from './ssao-config.js';
import { DEFAULT_STANDARD_PROFILE, resolveVolumetricFogProfile } from './standard-profile.js';

/** Appearance and topology requirements; work budgets belong to quality groups. */
export const RENDERING_REQUIREMENT_KEYS = [
  'renderPath',
  'pbr',
  'contactShadows',
  'ibl',
  'ambientOcclusion',
  'lightCount',
  'visibleSurface',
  'gi',
  'gpuOcclusion',
  'forwardPrepass',
  'forwardDirectionalShadowReceiver',
  'directOutput',
  'featureReadOnlyDepthBatching',
  'roughRefraction',
  'atmosphereLutModel',
  'outputContract',
  'atmosphere',
  'subsurfaceQuality',
  'defaultAntialias',
  'volumetricFog',
] as const;
export type RenderingRequirements = Partial<
  Pick<RenderProfile, Exclude<(typeof RENDERING_REQUIREMENT_KEYS)[number], 'ambientOcclusion'>>
> & {
  readonly ambientOcclusion?: (SsaoParameterConfig & { readonly enabled?: boolean }) | undefined;
};

export function renderingRequirementsOf(value: RenderingRequirements): RenderingRequirements {
  return Object.fromEntries(
    RENDERING_REQUIREMENT_KEYS.filter((key) => value[key] !== undefined).map((key) => [
      key,
      value[key],
    ]),
  );
}

export function renderProfileForRequirements(
  requirements: RenderingRequirements,
  mobile = false,
): RenderProfile {
  const { ambientOcclusion, ...selected } = renderingRequirementsOf(requirements);
  // Resolve defaults while an omitted setting is still distinct from an explicit request.
  const mobileForward =
    mobile && (selected.renderPath ?? DEFAULT_STANDARD_PROFILE.renderPath) === 'forward';
  return {
    ...DEFAULT_STANDARD_PROFILE,
    ...(mobileForward ? { forwardPrepass: 'auto' as const } : {}),
    ...selected,
    ambientOcclusion:
      ambientOcclusion === undefined
        ? DEFAULT_STANDARD_PROFILE.ambientOcclusion
        : {
            ...ambientOcclusion,
            enabled: ambientOcclusion.enabled === undefined ? true : ambientOcclusion.enabled,
          },
  };
}

export type RenderQualityLevel = 'low' | 'medium' | 'high' | 'epic' | 'cinematic';
type OptionalQualityLevel = 'off' | RenderQualityLevel;
export type LumenScalabilityTier = 'off' | RenderQualityLevel | 'ultra';
export type LumenReflectionScalabilityTier = RenderQualityLevel | 'ultra';
export type LumenTlasBuildMode = 'fast-build' | 'fast-trace';
/**
 * Platform key for layered scalability lookup (`base` -> platform family -> platform).
 * Desktop platforms (`base`, `windows`, `macos`, `linux`, `unknown`) inherit the base
 * table with zero duplication; `android` and `ios` layer platform deltas on top.
 */
export type ScalabilityPlatform =
  | 'base'
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'ios'
  | 'unknown';

/** UE 5.9.0 `BaseScalability.ini` (`GlobalIlluminationQuality` + `ReflectionQuality`) Lumen HWRT budgets. */
export interface LumenScalabilityBudgets {
  readonly gather: 'off' | 'irradiance-field' | 'screen-probe';
  readonly surfaceCacheAtlasSize: number;
  readonly surfaceCacheMaxLightsPerTile: 4 | 8;
  readonly surfaceCacheMaxCapturesPerFrame: number;
  readonly radiosityEnabled: boolean;
  readonly radiosityUpdateFactor: 64 | 128;
  readonly rcTraceBudget: number;
  readonly reflectionsEnabled: boolean;
  readonly maxReflectionRoughness: number;
  readonly maxReflectionBounces: number;
  readonly hitLightingAllowed: boolean;
  readonly lightingMode: 'surface-cache' | 'hit-lighting-for-reflections';
  /** UE 5.9.0 `SingleLayerWaterRendering.cpp`: Single-Layer Water reflections allowed at High/Epic/Cinematic (`false` Low/Medium). */
  readonly waterReflectionsAllowed: boolean;
  /** UE 5.9.0 `BaseScalability.ini:580-593` `r.Lumen.TranslucencyReflections.FrontLayer.Allow` (`false` Low/Medium/High, `true` Epic/Cinematic). */
  readonly frontLayerReflectionsAllowed: boolean;
  /** Backward-compatible secondary-reflection summary (`waterReflectionsAllowed || frontLayerReflectionsAllowed`). */
  readonly secondaryReflectionsAllowed: boolean;
  readonly rtSkinningEnabled: boolean;
  readonly maxDynamicBlasUpdatesPerFrame: number;
  /** UE 5.9.0 `r.Lumen.Reflections.DownsampleFactor` (`2` med, `1` high/ultra). */
  readonly reflectionsDownsampleFactor: 1 | 2;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.DownsampleFactor` (`32` med, `16` high, `8` ultra). */
  readonly spDownsampleFactor: 8 | 16 | 32;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.TracingOctahedronResolution` (`8` med/high, `16` ultra). */
  readonly spTracingOctahedronResolution: 8 | 16;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.NumAdaptiveProbes` (`16` med, `8` high, `4` ultra). */
  readonly spNumAdaptiveProbes: 4 | 8 | 16;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.RadianceCache.ProbeResolution` (`16` low/med, `32` high/ultra). */
  readonly rcProbeResolution: 16 | 32;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardTexelDensityScale` (`50` low, `100` med/high/ultra). */
  readonly cardTexelDensityScale: number;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardMinResolution` (`2` low/high/ultra, `4` med). */
  readonly cardMinResolution: 2 | 4;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardMaxResolution` (`256` low, `512` med/high/ultra). */
  readonly cardMaxResolution: 256 | 512;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardClipSphereCulling.Radius` in meters (`25` low, `0` med/high/ultra). */
  readonly cardClipSphereRadius: number;
  /** UE 5.9.0 `r.LumenScene.DirectLighting.UpdateFactor` (`128` low, `64` med, `32` high/ultra). */
  readonly directLightingUpdateFactor: 32 | 64 | 128;
  /** UE 5.9.0 `r.LumenScene.Radiosity.ProbeSpacing` (`4` low/high/ultra, `8` med). */
  readonly radiosityProbeSpacing: 4 | 8;
  /** UE 5.9.0 `r.LumenScene.Radiosity.HemisphereProbeResolution` (`3` low/med, `4` high/ultra). */
  readonly radiosityHemisphereProbeResolution: 3 | 4;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.ShortRangeAO.DownsampleFactor` (`1` low/high/ultra, `2` med). */
  readonly shortRangeAoDownsampleFactor: 1 | 2;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.ShortRangeAO.HorizonSearch.SliceCount` (`1` low, `2` med/high/ultra). */
  readonly shortRangeAoSliceCount: 1 | 2;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.ShortRangeAO.BentNormal` (`false` low/med, `true` high/ultra). */
  readonly shortRangeAoBentNormal: boolean;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.ShortRangeAO.HardwareRayTracing` (`false` default across all tiers). */
  readonly shortRangeAoHardwareRayTracing?: boolean | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.GridPixelSize` (`128` med, `64` high, `32` epic/cine). */
  readonly tvGridPixelSize: 32 | 64 | 128;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.SpatialFilter` (`false` low/med, `true` high/epic/cine). */
  readonly tvSpatialFilter: boolean;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.TraceFromVolume` (`false` med/high, `true` epic/cine). */
  readonly tvTraceFromVolume?: boolean | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.RadianceCache.GridResolution` (`12` med, `24` high/epic/cine). */
  readonly tvRcGridRes?: 12 | 24 | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.RadianceCache.ProbeResolution` (`8` med/high/epic, `16` cine). */
  readonly tvRcProbeResolution?: 8 | 16 | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.RadianceCache.NumProbesToTraceBudget` (`30` med, `70` high, `100` epic, `350` cine). */
  readonly tvRcTraceBudget?: number | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.TracingOctahedronResolution` (`3` med/high/epic, `4` cine). */
  readonly tvTracingOctRes?: 3 | 4 | undefined;
  /** UE 5.9.0 `r.Lumen.Reflections.MaxRoughnessToTraceForFoliage` (`0.2` med, `0.4` high/ultra). */
  readonly reflMaxRoughnessForFoliage: number;
  /** UE 5.9.0 `r.Lumen.TranslucencyReflections.FrontLayer.Enable` (`false` low/med/high, `true` ultra). */
  readonly reflFrontLayerEnable: boolean;
  /** UE 5.9.0 `r.RayTracing.Scene.BuildMode` (`'fast-build'` @0..@2, `'fast-trace'` @3/Ultra). */
  readonly tlasBuildMode: LumenTlasBuildMode;
  /** UE 5.9.0 `r.MeshCardRepresentation.SkeletalMesh` (`false` low, `true` med/high/ultra). */
  readonly skeletalMeshCards: boolean;
}
/**
 * Shared five-level scalability index from `Engine/Config/BaseScalability.ini`
 * (post-processing and effects): `0 = Low`, `1 = Medium`, `2 = High`, `3 = Epic`, `4 = Cinematic`.
 */
export type ScalabilityTier = 0 | 1 | 2 | 3 | 4;
export type PostProcessScalabilityTier = ScalabilityTier;

/** BaseScalability.ini, EffectsQuality 0/1/2/3/Cine. Distances are converted from km to m. */
export const CLOUD_SCALABILITY_TIERS = Object.freeze({
  0: Object.freeze({ enabled: false, distanceToMaxSamplesMeters: 25000 }),
  1: Object.freeze({ enabled: true, distanceToMaxSamplesMeters: 25000 }),
  2: Object.freeze({ enabled: true, distanceToMaxSamplesMeters: 15000 }),
  3: Object.freeze({ enabled: true, distanceToMaxSamplesMeters: 15000 }),
  4: Object.freeze({ enabled: true, distanceToMaxSamplesMeters: 15000 }),
} satisfies Record<
  ScalabilityTier,
  { readonly enabled: boolean; readonly distanceToMaxSamplesMeters: number }
>);

/**
 * 13-field post-processing scalability preset subset from UE 5.9.0 `Engine/Config/BaseScalability.ini:599-753`
 * (`[PostProcessQuality@0..3,@Cine]`). Not the entire file: Cine DOF extends through line 768 and
 * `r.SceneColorFringeQuality` (`0/0/1/1/1`) is independent of `r.Tonemapper.Quality`.
 *
 * Preset values vs manual override ranges: the tier presets populate `tonemapperQuality` in `{0, 2, 5}`
 * and `bloomQuality` in `{4, 5}`, whereas manual CVar overrides accept `0..5` (`tonemapperQuality`
 * 2 enables vignette, 4 enables grain; `bloomQuality` 0 disables bloom and 1..5 select pyramid levels).
 * `bloomScreenPercentage` (`25/35.355/50/50/100`) is the FFT Bloom screen-percentage budget, not the
 * standard Gaussian Bloom pyramid level count. All 5 tiers set `r.EyeAdaptationQuality=2` (only an
 * explicit `1` selects Basic), and no quality-tier hard gate restricts bilateral LocalExposure.
 */
export interface PostProcessScalabilityTierConfig {
  readonly tier: PostProcessScalabilityTier;
  readonly eyeAdaptationQuality: 1 | 2;
  readonly bloomQuality: 0 | 1 | 2 | 3 | 4 | 5;
  readonly bloomScreenPercentage: number;
  readonly tonemapperQuality: 0 | 1 | 2 | 3 | 4 | 5;
  readonly lutSize: 32 | 64;
  readonly lutShaper: boolean;
  readonly lightShaftQuality: 0 | 1;
  readonly motionBlurQuality: 0 | 3 | 4;
  readonly ambientOcclusionLevels: -1 | 0 | 1 | 2 | 3;
  readonly ambientOcclusionMaxQuality: 0 | 60 | 100;
  readonly ambientOcclusionMipLevelFactor: number;
  readonly ambientOcclusionRadiusScale: number;
  readonly gtaoNumAngles: 2 | 4;
}

/**
 * The resolved tier includes the AO multi-bounce flag and an optional camera contrast default.
 * Authored local exposure remains independent of this default on every tier.
 */
export interface PostProcessScalabilityBudgets extends PostProcessScalabilityTierConfig {
  readonly aoMultiBounce: boolean;
  /** Highlight and shadow contrast for cameras that request the quality default. */
  readonly defaultLocalExposureContrastScale?: number;
}

export interface RenderQualityGroups {
  readonly resolution: RenderQualityLevel;
  readonly shadows: OptionalQualityLevel;
  readonly ambientOcclusion: RenderQualityLevel;
  readonly reflections: RenderQualityLevel;
  readonly globalIllumination: OptionalQualityLevel;
  readonly volumetrics: RenderQualityLevel;
  readonly textures: RenderQualityLevel;
  readonly shading: RenderQualityLevel;
}

/** Concrete, immutable budgets consumed by extraction, graph and shader owners. */
export interface RenderQualityBudgets {
  /** Fixed scene pixel budget, independent of the display and overlay. */
  readonly sceneShortSide?: number;
  readonly resolutionScale: number;
  /** A resolved zero budget disables dynamic light maps. A size limit of zero remains unbounded. */
  readonly shadowMapSize: number;
  /** Maximum directional cascades. Zero disables CSM without removing direct light. */
  readonly shadowCascades: number;
  /** Applied only to directional lights whose filter is auto. */
  readonly defaultDirectionalShadowFilter?: 'pcfMobile3';
  /** Platform allocation for the fast camera volume. RGB uses its own volume. */
  readonly fastAerialDepth?: 4;
  readonly ambientOcclusion: {
    readonly quality: RenderQualityLevel;
    readonly resolutionScale: number;
  };
  readonly ssr: {
    readonly quality?: RenderQualityLevel;
    readonly resolutionScale: 0.5 | 1;
    readonly hizIterations: number;
    readonly linearIterations: number;
    readonly refineSteps: number;
  };
  /** Volumetrics group, independent of post-processing and shadows. */
  readonly cloudTier?: ScalabilityTier;
  /** Optional device reduction applied to the authored view multiplier. */
  readonly cloudSampleScale: number;
  /** Upper bound on per-point shadow samples. Zero leaves the authored count unchanged. */
  readonly cloudShadowSamples: number;
  readonly renderPipelineCapacity?: 2 | 3 | 4;
  readonly lumen?: LumenScalabilityBudgets;
  readonly postProcess?: PostProcessScalabilityBudgets;
}

/** Explicit project/device ceilings, composed with tier budgets using the stricter value. */
export type RenderQualityLimits = Partial<
  Omit<
    RenderQualityBudgets,
    | 'ambientOcclusion'
    | 'ssr'
    | 'lumen'
    | 'postProcess'
    | 'cloudTier'
    | 'sceneShortSide'
    | 'defaultDirectionalShadowFilter'
    | 'fastAerialDepth'
  >
> & {
  readonly ambientOcclusion?: Partial<RenderQualityBudgets['ambientOcclusion']>;
  readonly ssr?: Partial<RenderQualityBudgets['ssr']>;
  /** Minimum mip skip. Larger values retain fewer eligible GPU mip levels. */
  readonly textureMipSkip?: number;
};

const QUALITY_LEVELS = ['low', 'medium', 'high', 'epic', 'cinematic'] as const;
const levelIndex = (level: RenderQualityLevel) => QUALITY_LEVELS.indexOf(level);
const minLevel = (a: RenderQualityLevel, b: RenderQualityLevel | undefined) =>
  b !== undefined && levelIndex(b) < levelIndex(a) ? b : a;

const LUMEN_GI_OFF = Object.freeze({
  gather: 'off' as const,
  surfaceCacheAtlasSize: 2048,
  surfaceCacheMaxLightsPerTile: 4 as const,
  surfaceCacheMaxCapturesPerFrame: 100,
  radiosityEnabled: false,
  radiosityUpdateFactor: 128 as const,
  rcTraceBudget: 32,
  hitLightingAllowed: false,
  lightingMode: 'surface-cache' as const,
  rtSkinningEnabled: false,
  maxDynamicBlasUpdatesPerFrame: 0,
  spDownsampleFactor: 32 as const,
  spTracingOctahedronResolution: 8 as const,
  spNumAdaptiveProbes: 16 as const,
  rcProbeResolution: 16 as const,
  cardTexelDensityScale: 50,
  cardMinResolution: 2 as const,
  cardMaxResolution: 256 as const,
  cardClipSphereRadius: 0.0,
  directLightingUpdateFactor: 128 as const,
  radiosityProbeSpacing: 4 as const,
  radiosityHemisphereProbeResolution: 3 as const,
  shortRangeAoDownsampleFactor: 1 as const,
  shortRangeAoSliceCount: 1 as const,
  shortRangeAoBentNormal: false,
  shortRangeAoHardwareRayTracing: false,
  tvGridPixelSize: 64 as const,
  tvSpatialFilter: false,
  tvTraceFromVolume: false,
  tvRcGridRes: 12 as const,
  tvRcProbeResolution: 8 as const,
  tvRcTraceBudget: 30,
  tvTracingOctRes: 3 as const,
  tlasBuildMode: 'fast-build' as const,
  skeletalMeshCards: false,
});

const LUMEN_GI_CINEMATIC = Object.freeze({
  gather: 'screen-probe' as const,
  surfaceCacheAtlasSize: 4096,
  surfaceCacheMaxLightsPerTile: 8 as const,
  surfaceCacheMaxCapturesPerFrame: 300,
  radiosityEnabled: true,
  radiosityUpdateFactor: 64 as const,
  rcTraceBudget: 350,
  hitLightingAllowed: true,
  lightingMode: 'hit-lighting-for-reflections' as const,
  rtSkinningEnabled: true,
  maxDynamicBlasUpdatesPerFrame: 0,
  spDownsampleFactor: 8 as const,
  spTracingOctahedronResolution: 16 as const,
  spNumAdaptiveProbes: 4 as const,
  rcProbeResolution: 32 as const,
  cardTexelDensityScale: 100,
  cardMinResolution: 2 as const,
  cardMaxResolution: 512 as const,
  cardClipSphereRadius: 0.0,
  directLightingUpdateFactor: 32 as const,
  radiosityProbeSpacing: 4 as const,
  radiosityHemisphereProbeResolution: 4 as const,
  shortRangeAoDownsampleFactor: 1 as const,
  shortRangeAoSliceCount: 2 as const,
  shortRangeAoBentNormal: true,
  shortRangeAoHardwareRayTracing: false,
  tvGridPixelSize: 32 as const,
  tvSpatialFilter: true,
  tvTraceFromVolume: true,
  tvRcGridRes: 24 as const,
  tvRcProbeResolution: 16 as const,
  tvRcTraceBudget: 350,
  tvTracingOctRes: 4 as const,
  tlasBuildMode: 'fast-trace' as const,
  skeletalMeshCards: true,
});

const LUMEN_GI_TIER_TABLE = {
  off: LUMEN_GI_OFF,
  // UE 5.9.0 GlobalIlluminationQuality@0 (Low: DiffuseIndirect.Allow=0)
  low: LUMEN_GI_OFF,
  // UE 5.9.0 GlobalIlluminationQuality@1 (Medium: Irradiance Volume)
  medium: Object.freeze({
    gather: 'irradiance-field' as const,
    surfaceCacheAtlasSize: 2048,
    surfaceCacheMaxLightsPerTile: 4 as const,
    surfaceCacheMaxCapturesPerFrame: 100,
    radiosityEnabled: true,
    radiosityUpdateFactor: 128 as const,
    rcTraceBudget: 64,
    hitLightingAllowed: false,
    lightingMode: 'surface-cache' as const,
    rtSkinningEnabled: false,
    maxDynamicBlasUpdatesPerFrame: 1000,
    spDownsampleFactor: 32 as const,
    spTracingOctahedronResolution: 8 as const,
    spNumAdaptiveProbes: 16 as const,
    rcProbeResolution: 16 as const,
    cardTexelDensityScale: 50,
    cardMinResolution: 2 as const,
    cardMaxResolution: 256 as const,
    cardClipSphereRadius: 25.0,
    directLightingUpdateFactor: 128 as const,
    radiosityProbeSpacing: 4 as const,
    radiosityHemisphereProbeResolution: 3 as const,
    shortRangeAoDownsampleFactor: 1 as const,
    shortRangeAoSliceCount: 1 as const,
    shortRangeAoBentNormal: false,
    shortRangeAoHardwareRayTracing: false,
    tvGridPixelSize: 128 as const,
    tvSpatialFilter: false,
    tvTraceFromVolume: false,
    tvRcGridRes: 12 as const,
    tvRcProbeResolution: 8 as const,
    tvRcTraceBudget: 30,
    tvTracingOctRes: 3 as const,
    tlasBuildMode: 'fast-build' as const,
    skeletalMeshCards: false,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@2 (High: ScreenProbeGather 32x)
  high: Object.freeze({
    gather: 'screen-probe' as const,
    surfaceCacheAtlasSize: 3584,
    surfaceCacheMaxLightsPerTile: 4 as const,
    surfaceCacheMaxCapturesPerFrame: 200,
    radiosityEnabled: true,
    radiosityUpdateFactor: 128 as const,
    rcTraceBudget: 100,
    hitLightingAllowed: false,
    lightingMode: 'surface-cache' as const,
    rtSkinningEnabled: true,
    maxDynamicBlasUpdatesPerFrame: 0,
    spDownsampleFactor: 32 as const,
    spTracingOctahedronResolution: 8 as const,
    spNumAdaptiveProbes: 16 as const,
    rcProbeResolution: 16 as const,
    cardTexelDensityScale: 100,
    cardMinResolution: 4 as const,
    cardMaxResolution: 512 as const,
    cardClipSphereRadius: 0.0,
    directLightingUpdateFactor: 64 as const,
    radiosityProbeSpacing: 8 as const,
    radiosityHemisphereProbeResolution: 3 as const,
    shortRangeAoDownsampleFactor: 2 as const,
    shortRangeAoSliceCount: 2 as const,
    shortRangeAoBentNormal: false,
    shortRangeAoHardwareRayTracing: false,
    tvGridPixelSize: 64 as const,
    tvSpatialFilter: true,
    tvTraceFromVolume: false,
    tvRcGridRes: 24 as const,
    tvRcProbeResolution: 8 as const,
    tvRcTraceBudget: 70,
    tvTracingOctRes: 3 as const,
    tlasBuildMode: 'fast-build' as const,
    skeletalMeshCards: true,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@3 (Epic: ScreenProbeGather 16x + HitLighting allowed)
  epic: Object.freeze({
    gather: 'screen-probe' as const,
    surfaceCacheAtlasSize: 4096,
    surfaceCacheMaxLightsPerTile: 8 as const,
    surfaceCacheMaxCapturesPerFrame: 300,
    radiosityEnabled: true,
    radiosityUpdateFactor: 64 as const,
    rcTraceBudget: 150,
    hitLightingAllowed: true,
    lightingMode: 'surface-cache' as const,
    rtSkinningEnabled: true,
    maxDynamicBlasUpdatesPerFrame: 0,
    spDownsampleFactor: 16 as const,
    spTracingOctahedronResolution: 8 as const,
    spNumAdaptiveProbes: 8 as const,
    rcProbeResolution: 32 as const,
    cardTexelDensityScale: 100,
    cardMinResolution: 2 as const,
    cardMaxResolution: 512 as const,
    cardClipSphereRadius: 0.0,
    directLightingUpdateFactor: 32 as const,
    radiosityProbeSpacing: 4 as const,
    radiosityHemisphereProbeResolution: 4 as const,
    shortRangeAoDownsampleFactor: 1 as const,
    shortRangeAoSliceCount: 2 as const,
    shortRangeAoBentNormal: true,
    shortRangeAoHardwareRayTracing: false,
    tvGridPixelSize: 32 as const,
    tvSpatialFilter: true,
    tvTraceFromVolume: true,
    tvRcGridRes: 24 as const,
    tvRcProbeResolution: 8 as const,
    tvRcTraceBudget: 100,
    tvTracingOctRes: 3 as const,
    tlasBuildMode: 'fast-trace' as const,
    skeletalMeshCards: true,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@Cine (Cinematic: ScreenProbeGather 8x)
  cinematic: LUMEN_GI_CINEMATIC,
  ultra: LUMEN_GI_CINEMATIC,
} as const;

const LUMEN_REFL_DISABLED = Object.freeze({
  reflectionsEnabled: false,
  reflectionsDownsampleFactor: 2 as const,
  maxReflectionRoughness: 0.25,
  maxReflectionBounces: 1 as const,
  waterReflectionsAllowed: false,
  frontLayerReflectionsAllowed: false,
  secondaryReflectionsAllowed: false,
  reflMaxRoughnessForFoliage: 0.2,
  reflFrontLayerEnable: false,
});

const LUMEN_REFL_CINEMATIC = Object.freeze({
  reflectionsEnabled: true,
  reflectionsDownsampleFactor: 1 as const,
  maxReflectionRoughness: 0.4,
  maxReflectionBounces: 2 as const,
  waterReflectionsAllowed: true,
  frontLayerReflectionsAllowed: true,
  secondaryReflectionsAllowed: true,
  reflMaxRoughnessForFoliage: 0.4,
  reflFrontLayerEnable: true,
});

const LUMEN_REFL_TIER_TABLE = {
  // UE 5.9.0 ReflectionQuality@0/@1: r.Lumen.Reflections.Allow=0
  low: LUMEN_REFL_DISABLED,
  medium: LUMEN_REFL_DISABLED,
  // UE 5.9.0 ReflectionQuality@2 (High): Reflections.Allow=1, DownsampleFactor=2,
  // Single-Layer Water reflections allowed (`SingleLayerWaterRendering.cpp`), FrontLayer.Allow=0.
  high: Object.freeze({
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 2 as const,
    maxReflectionRoughness: 0.25,
    maxReflectionBounces: 1 as const,
    waterReflectionsAllowed: true,
    frontLayerReflectionsAllowed: false,
    secondaryReflectionsAllowed: true,
    reflMaxRoughnessForFoliage: 0.2,
    reflFrontLayerEnable: false,
  }),
  // UE 5.9.0 ReflectionQuality@3 (Epic): Reflections.Allow=1, DownsampleFactor=1, FrontLayer.Allow=1
  epic: Object.freeze({
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 1 as const,
    maxReflectionRoughness: 0.4,
    maxReflectionBounces: 2 as const,
    waterReflectionsAllowed: true,
    frontLayerReflectionsAllowed: true,
    secondaryReflectionsAllowed: true,
    reflMaxRoughnessForFoliage: 0.4,
    reflFrontLayerEnable: false,
  }),
  // UE 5.9.0 ReflectionQuality@Cine: FrontLayer.Enable=1
  cinematic: LUMEN_REFL_CINEMATIC,
  ultra: LUMEN_REFL_CINEMATIC,
} as const;

/**
 * Verbatim 13-field post-processing subset from UE 5.9.0 `Engine/Config/BaseScalability.ini:599-753`
 * (`[PostProcessQuality@0..3,@Cine]`, `0 = Low`, `1 = Medium`, `2 = High`, `3 = Epic`, `4 = Cinematic`).
 * Distinct from the full file (Cine DOF continues through line 768; `r.SceneColorFringeQuality`
 * `0/0/1/1/1` is tracked independently of `r.Tonemapper.Quality`).
 */
export const POST_PROCESS_SCALABILITY_TIERS: Readonly<
  Record<PostProcessScalabilityTier, PostProcessScalabilityTierConfig>
> = Object.freeze({
  0: Object.freeze({
    tier: 0,
    eyeAdaptationQuality: 2,
    bloomQuality: 4,
    bloomScreenPercentage: 25,
    tonemapperQuality: 0,
    lutSize: 32,
    lutShaper: false,
    lightShaftQuality: 0,
    motionBlurQuality: 0,
    ambientOcclusionLevels: 0,
    ambientOcclusionMaxQuality: 0,
    ambientOcclusionMipLevelFactor: 1.0,
    ambientOcclusionRadiusScale: 1.2,
    gtaoNumAngles: 2,
  }),
  1: Object.freeze({
    tier: 1,
    eyeAdaptationQuality: 2,
    bloomQuality: 4,
    bloomScreenPercentage: 35.355,
    tonemapperQuality: 2,
    lutSize: 32,
    lutShaper: false,
    lightShaftQuality: 0,
    motionBlurQuality: 3,
    ambientOcclusionLevels: -1,
    ambientOcclusionMaxQuality: 60,
    ambientOcclusionMipLevelFactor: 1.0,
    ambientOcclusionRadiusScale: 1.5,
    gtaoNumAngles: 2,
  }),
  2: Object.freeze({
    tier: 2,
    eyeAdaptationQuality: 2,
    bloomQuality: 5,
    bloomScreenPercentage: 50,
    tonemapperQuality: 5,
    lutSize: 32,
    lutShaper: false,
    lightShaftQuality: 1,
    motionBlurQuality: 3,
    ambientOcclusionLevels: -1,
    ambientOcclusionMaxQuality: 100,
    ambientOcclusionMipLevelFactor: 0.6,
    ambientOcclusionRadiusScale: 1.5,
    gtaoNumAngles: 2,
  }),
  3: Object.freeze({
    tier: 3,
    eyeAdaptationQuality: 2,
    bloomQuality: 5,
    bloomScreenPercentage: 50,
    tonemapperQuality: 5,
    lutSize: 32,
    lutShaper: false,
    lightShaftQuality: 1,
    motionBlurQuality: 4,
    ambientOcclusionLevels: -1,
    ambientOcclusionMaxQuality: 100,
    ambientOcclusionMipLevelFactor: 0.4,
    ambientOcclusionRadiusScale: 1.0,
    gtaoNumAngles: 2,
  }),
  4: Object.freeze({
    tier: 4,
    eyeAdaptationQuality: 2,
    bloomQuality: 5,
    bloomScreenPercentage: 100,
    tonemapperQuality: 5,
    lutSize: 64,
    lutShaper: true,
    lightShaftQuality: 1,
    motionBlurQuality: 4,
    ambientOcclusionLevels: -1,
    ambientOcclusionMaxQuality: 100,
    ambientOcclusionMipLevelFactor: 0.4,
    ambientOcclusionRadiusScale: 1.0,
    gtaoNumAngles: 4,
  }),
});

type PostProcessTierDelta = Partial<Omit<PostProcessScalabilityTierConfig, 'tier'>>;

function overlayPostProcessTiers(
  base: Readonly<Record<PostProcessScalabilityTier, PostProcessScalabilityTierConfig>>,
  deltas: Readonly<Partial<Record<PostProcessScalabilityTier, PostProcessTierDelta>>>,
): Readonly<Record<PostProcessScalabilityTier, PostProcessScalabilityTierConfig>> {
  return Object.freeze({
    0: Object.freeze({ ...base[0], ...deltas[0] }),
    1: Object.freeze({ ...base[1], ...deltas[1] }),
    2: Object.freeze({ ...base[2], ...deltas[2] }),
    3: Object.freeze({ ...base[3], ...deltas[3] }),
    4: Object.freeze({ ...base[4], ...deltas[4] }),
  });
}

// UE 5.9.0 `Engine/Config/Android/AndroidScalability.ini:111-147` delta over `BaseScalability.ini`.
const ANDROID_POST_PROCESS_SCALABILITY_TIERS = overlayPostProcessTiers(
  POST_PROCESS_SCALABILITY_TIERS,
  {
    0: {
      eyeAdaptationQuality: 1,
      bloomQuality: 0,
      tonemapperQuality: 1,
      lightShaftQuality: 0,
      ambientOcclusionLevels: 0,
    },
    1: {
      eyeAdaptationQuality: 1,
      bloomQuality: 1,
      tonemapperQuality: 2,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 0,
    },
    2: {
      eyeAdaptationQuality: 1,
      bloomQuality: 2,
      tonemapperQuality: 3,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 1,
    },
    3: {
      eyeAdaptationQuality: 1,
      bloomQuality: 3,
      tonemapperQuality: 3,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 1,
    },
    4: {
      eyeAdaptationQuality: 1,
      bloomQuality: 3,
      tonemapperQuality: 3,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 1,
    },
  },
);

// UE 5.9.0 `Engine/Config/IOS/IOSScalability.ini:111-147` differs from Android only on LightShafts @1/@2.
const IOS_POST_PROCESS_SCALABILITY_TIERS = overlayPostProcessTiers(
  ANDROID_POST_PROCESS_SCALABILITY_TIERS,
  {
    1: { lightShaftQuality: 0 },
    2: { lightShaftQuality: 0 },
  },
);

const POST_PROCESS_SCALABILITY_PLATFORM_TABLES: Readonly<
  Record<
    ScalabilityPlatform,
    Readonly<Record<PostProcessScalabilityTier, PostProcessScalabilityTierConfig>>
  >
> = Object.freeze({
  base: POST_PROCESS_SCALABILITY_TIERS,
  windows: POST_PROCESS_SCALABILITY_TIERS,
  macos: POST_PROCESS_SCALABILITY_TIERS,
  linux: POST_PROCESS_SCALABILITY_TIERS,
  unknown: POST_PROCESS_SCALABILITY_TIERS,
  android: ANDROID_POST_PROCESS_SCALABILITY_TIERS,
  ios: IOS_POST_PROCESS_SCALABILITY_TIERS,
});

/**
 * Returns the 13-field post-processing scalability configuration for tier `0..4`
 * (`0 = Low`, `1 = Medium`, `2 = High`, `3 = Epic`, `4 = Cinematic`) on `platform`.
 * Desktop platforms inherit `POST_PROCESS_SCALABILITY_TIERS` directly; `android` and `ios`
 * layer their respective platform deltas (`AndroidScalability.ini` / `IOSScalability.ini`).
 */
export function resolvePostProcessScalabilityTier(
  tier: PostProcessScalabilityTier,
  platform: ScalabilityPlatform = 'base',
): PostProcessScalabilityTierConfig {
  return (POST_PROCESS_SCALABILITY_PLATFORM_TABLES[platform] ?? POST_PROCESS_SCALABILITY_TIERS)[
    tier
  ];
}

/** Direct 1:1 mapping from 5-level `RenderQualityLevel` onto `ScalabilityTier` (`0..4`). */
const RENDER_QUALITY_TO_SCALABILITY_TIER: Readonly<Record<RenderQualityLevel, ScalabilityTier>> =
  Object.freeze({
    low: 0,
    medium: 1,
    high: 2,
    epic: 3,
    cinematic: 4,
  });

/**
 * Resolves post-processing scalability budgets for 5-level `RenderQualityLevel`
 * (`low -> 0`, `medium -> 1`, `high -> 2`, `epic -> 3`, `cinematic -> 4`) on `platform`.
 * AO scalability fields follow `aoLevel` when it differs from `shadingLevel`.
 */
export function resolvePostProcessScalabilityBudgets(
  shadingLevel: RenderQualityLevel,
  aoLevel: RenderQualityLevel = shadingLevel,
  platform: ScalabilityPlatform = 'base',
): PostProcessScalabilityBudgets {
  const shadingTier = resolvePostProcessScalabilityTier(
    RENDER_QUALITY_TO_SCALABILITY_TIER[shadingLevel],
    platform,
  );
  const aoTier = resolvePostProcessScalabilityTier(
    RENDER_QUALITY_TO_SCALABILITY_TIER[aoLevel],
    platform,
  );
  return Object.freeze({
    ...shadingTier,
    ...(shadingTier.tier >= 2 && !isMobileScalabilityPlatform(platform) && platform !== 'unknown'
      ? { defaultLocalExposureContrastScale: 0.8 }
      : {}),
    ambientOcclusionLevels: aoTier.ambientOcclusionLevels,
    ambientOcclusionMaxQuality: aoTier.ambientOcclusionMaxQuality,
    ambientOcclusionMipLevelFactor: aoTier.ambientOcclusionMipLevelFactor,
    ambientOcclusionRadiusScale: aoTier.ambientOcclusionRadiusScale,
    gtaoNumAngles: aoTier.gtaoNumAngles,
    aoMultiBounce: aoTier.ambientOcclusionLevels !== 0 && aoTier.ambientOcclusionMaxQuality > 0,
  });
}

/** Resolves the full UE 5.9.0 Lumen HWRT GI + Reflections scalability budget table. */
export function resolveLumenScalabilityBudgets(
  giLevel: LumenScalabilityTier,
  reflectionsLevel: LumenReflectionScalabilityTier = 'high',
): LumenScalabilityBudgets {
  const giTier = LUMEN_GI_TIER_TABLE[giLevel];
  const reflTier = LUMEN_REFL_TIER_TABLE[reflectionsLevel];
  const giActive = giLevel !== 'off' && giLevel !== 'low';
  return Object.freeze({
    ...giTier,
    reflectionsEnabled: giActive && reflTier.reflectionsEnabled,
    reflectionsDownsampleFactor: reflTier.reflectionsDownsampleFactor,
    maxReflectionRoughness: reflTier.maxReflectionRoughness,
    maxReflectionBounces: reflTier.maxReflectionBounces,
    waterReflectionsAllowed: giActive && reflTier.waterReflectionsAllowed,
    frontLayerReflectionsAllowed: giActive && reflTier.frontLayerReflectionsAllowed,
    secondaryReflectionsAllowed: giActive && reflTier.secondaryReflectionsAllowed,
    reflMaxRoughnessForFoliage: reflTier.reflMaxRoughnessForFoliage,
    reflFrontLayerEnable: giActive && reflTier.reflFrontLayerEnable,
  });
}

/**
 * Merges scalability defaults underneath explicit user options so caller overrides
 * on `enableLumenHwrt(...)` always take precedence over tier defaults.
 */
export function applyLumenScalabilityToOptions<
  T extends {
    readonly giEnabled?: boolean | undefined;
    readonly mode?: 'off' | 'irradiance-field' | 'screen-probe' | undefined;
    readonly lightingMode?:
      | 'surface-cache'
      | 'hit-lighting-for-reflections'
      | 'hit-lighting'
      | undefined;
    readonly surfaceCacheAtlasSize?: number | undefined;
    readonly surfaceCacheMaxCapturesPerFrame?: number | undefined;
    readonly surfaceCacheMaxLightsPerTile?: 1 | 2 | 4 | 8 | 16 | 32 | undefined;
    readonly radiosityEnabled?: boolean | undefined;
    readonly radiosityUpdateFactor?: number | undefined;
    readonly rcTraceBudget?: number | undefined;
    readonly reflectionsEnabled?: boolean | undefined;
    readonly maxReflectionRoughness?: number | undefined;
    readonly maxReflectionBounces?: number | undefined;
    readonly secondaryReflectionsAllowed?: boolean | undefined;
    readonly frontLayerReflectionsAllowed?: boolean | undefined;
    readonly rtSkinningEnabled?: boolean | undefined;
    readonly maxDynamicBlasUpdatesPerFrame?: number | undefined;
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
    readonly tlasBuildMode?: LumenTlasBuildMode | undefined;
    readonly skeletalMeshCards?: boolean | undefined;
  },
>(options: T | undefined, scalability: LumenScalabilityBudgets | undefined): T | undefined {
  if (scalability === undefined) return options;
  const o = options ?? ({} as T);
  const defaultMode =
    scalability.gather === 'off' && o.giEnabled === true ? 'screen-probe' : scalability.gather;
  return {
    mode: defaultMode,
    lightingMode: scalability.lightingMode,
    surfaceCacheAtlasSize: scalability.surfaceCacheAtlasSize,
    surfaceCacheMaxCapturesPerFrame: scalability.surfaceCacheMaxCapturesPerFrame,
    surfaceCacheMaxLightsPerTile: scalability.surfaceCacheMaxLightsPerTile,
    radiosityEnabled: scalability.radiosityEnabled,
    radiosityUpdateFactor: scalability.radiosityUpdateFactor,
    rcTraceBudget: scalability.rcTraceBudget,
    reflectionsEnabled: scalability.reflectionsEnabled,
    maxReflectionRoughness: scalability.maxReflectionRoughness,
    maxReflectionBounces: scalability.maxReflectionBounces,
    secondaryReflectionsAllowed: scalability.secondaryReflectionsAllowed,
    frontLayerReflectionsAllowed: scalability.frontLayerReflectionsAllowed,
    rtSkinningEnabled: scalability.rtSkinningEnabled,
    maxDynamicBlasUpdatesPerFrame: scalability.maxDynamicBlasUpdatesPerFrame,
    reflectionsDownsampleFactor: scalability.reflectionsDownsampleFactor,
    spDownsampleFactor: scalability.spDownsampleFactor,
    spTracingOctahedronResolution: scalability.spTracingOctahedronResolution,
    spNumAdaptiveProbes: scalability.spNumAdaptiveProbes,
    rcProbeResolution: scalability.rcProbeResolution,
    cardTexelDensityScale: scalability.cardTexelDensityScale,
    cardMinResolution: scalability.cardMinResolution,
    cardMaxResolution: scalability.cardMaxResolution,
    cardClipSphereRadius: scalability.cardClipSphereRadius,
    directLightingUpdateFactor: scalability.directLightingUpdateFactor,
    radiosityProbeSpacing: scalability.radiosityProbeSpacing,
    radiosityHemisphereProbeResolution: scalability.radiosityHemisphereProbeResolution,
    shortRangeAoDownsampleFactor: scalability.shortRangeAoDownsampleFactor,
    shortRangeAoSliceCount: scalability.shortRangeAoSliceCount,
    shortRangeAoBentNormal: scalability.shortRangeAoBentNormal,
    shortRangeAoHardwareRayTracing: scalability.shortRangeAoHardwareRayTracing,
    tvGridPixelSize: scalability.tvGridPixelSize,
    tvSpatialFilter: scalability.tvSpatialFilter,
    ...(scalability.tvTraceFromVolume !== undefined
      ? { tvTraceFromVolume: scalability.tvTraceFromVolume }
      : {}),
    ...(scalability.tvRcGridRes !== undefined ? { tvRcGridRes: scalability.tvRcGridRes } : {}),
    ...(scalability.tvRcProbeResolution !== undefined
      ? { tvRcProbeResolution: scalability.tvRcProbeResolution }
      : {}),
    ...(scalability.tvRcTraceBudget !== undefined
      ? { tvRcTraceBudget: scalability.tvRcTraceBudget }
      : {}),
    ...(scalability.tvTracingOctRes !== undefined
      ? { tvTracingOctRes: scalability.tvTracingOctRes }
      : {}),
    reflMaxRoughnessForFoliage: scalability.reflMaxRoughnessForFoliage,
    reflFrontLayerEnable: scalability.reflFrontLayerEnable,
    tlasBuildMode: scalability.tlasBuildMode,
    skeletalMeshCards: scalability.skeletalMeshCards,
    ...Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined)),
  } as T;
}

interface PlatformScalabilityBudgetTable {
  readonly resolutionScale: readonly [number, number, number, number, number];
  readonly shadowMapSize: readonly [number, number, number, number, number, number];
  readonly shadowCascades: readonly [number, number, number, number, number, number];
  readonly aoResolutionScale: readonly [number, number, number, number, number];
  readonly ssrResolutionScale: readonly [0.5 | 1, 0.5 | 1, 0.5 | 1, 0.5 | 1, 0.5 | 1];
  readonly ssrHizIterations: readonly [number, number, number, number, number];
  readonly ssrLinearIterations: readonly [number, number, number, number, number];
  readonly ssrRefineSteps: readonly [number, number, number, number, number];
}

const BASE_PLATFORM_BUDGET_TABLE: PlatformScalabilityBudgetTable =
  Object.freeze<PlatformScalabilityBudgetTable>({
    resolutionScale: [0.5, 0.75, 1, 1, 1],
    shadowMapSize: [0, 512, 1024, 2048, 2048, 4096],
    shadowCascades: [0, 1, 2, 4, 4, 4],
    aoResolutionScale: [0.5, 0.5, 1, 1, 1],
    ssrResolutionScale: [0.5, 0.5, 1, 1, 1],
    ssrHizIterations: [16, 32, 64, 64, 64],
    ssrLinearIterations: [256, 512, 1024, 1024, 1024],
    ssrRefineSteps: [3, 4, 5, 5, 5],
  });

// Mobile delta over base (`AndroidScalability.ini` / `IOSScalability.ini`):
// CSM cascades `1/1/2/3/3`, single-level AO at 0.5x on High and 1.0x on Epic+, lighter SSR.
const MOBILE_PLATFORM_BUDGET_TABLE: PlatformScalabilityBudgetTable =
  Object.freeze<PlatformScalabilityBudgetTable>({
    ...BASE_PLATFORM_BUDGET_TABLE,
    shadowMapSize: [0, 512, 1024, 2048, 2048, 2048],
    shadowCascades: [0, 1, 1, 2, 3, 3],
    aoResolutionScale: [0.5, 0.5, 0.5, 1, 1],
    ssrResolutionScale: [0.5, 0.5, 0.5, 0.5, 0.5],
    ssrHizIterations: [16, 16, 16, 32, 32],
    ssrLinearIterations: [256, 256, 256, 512, 512],
    ssrRefineSteps: [3, 3, 3, 4, 4],
  });

const PLATFORM_BUDGET_TABLES: Readonly<
  Record<ScalabilityPlatform, PlatformScalabilityBudgetTable>
> = Object.freeze({
  base: BASE_PLATFORM_BUDGET_TABLE,
  windows: BASE_PLATFORM_BUDGET_TABLE,
  macos: BASE_PLATFORM_BUDGET_TABLE,
  linux: BASE_PLATFORM_BUDGET_TABLE,
  unknown: BASE_PLATFORM_BUDGET_TABLE,
  android: MOBILE_PLATFORM_BUDGET_TABLE,
  ios: MOBILE_PLATFORM_BUDGET_TABLE,
});

const isMobileScalabilityPlatform = (platform: ScalabilityPlatform): boolean =>
  platform === 'android' || platform === 'ios';

function normalizeScalabilityPlatform(
  platform: boolean | ScalabilityPlatform | undefined,
): ScalabilityPlatform {
  if (platform === true) return 'android';
  if (platform === false || platform === undefined) return 'base';
  return platform;
}

export function resolveRenderQualityBudgets(
  groups: RenderQualityGroups,
  limits?: RenderQualityLimits,
  platform: ScalabilityPlatform = 'base',
): RenderQualityBudgets {
  const table = PLATFORM_BUDGET_TABLES[platform] ?? BASE_PLATFORM_BUDGET_TABLE;
  const resolution = levelIndex(groups.resolution);
  const shadow = groups.shadows === 'off' ? 0 : levelIndex(groups.shadows) + 1;
  const aoIndex = levelIndex(groups.ambientOcclusion);
  const reflection = levelIndex(groups.reflections);
  const cloudTier = RENDER_QUALITY_TO_SCALABILITY_TIER[groups.volumetrics];
  const shading = levelIndex(groups.shading);
  const renderPipelineCapacity: 2 | 3 = resolution >= 2 && shading >= 2 ? 3 : 2;
  const budget: RenderQualityBudgets = Object.freeze({
    resolutionScale: table.resolutionScale[resolution] ?? 1,
    shadowMapSize: table.shadowMapSize[shadow] ?? 2048,
    shadowCascades: table.shadowCascades[shadow] ?? 4,
    ambientOcclusion: Object.freeze({
      quality: groups.ambientOcclusion,
      resolutionScale: table.aoResolutionScale[aoIndex] ?? 1,
    }),
    ssr: Object.freeze({
      quality: groups.reflections,
      resolutionScale: table.ssrResolutionScale[reflection] ?? 1,
      hizIterations: table.ssrHizIterations[reflection] ?? 64,
      linearIterations: table.ssrLinearIterations[reflection] ?? 1024,
      refineSteps: table.ssrRefineSteps[reflection] ?? 5,
    }),
    cloudTier,
    cloudSampleScale: 1,
    cloudShadowSamples: 0,
    renderPipelineCapacity,
    lumen: resolveLumenScalabilityBudgets(groups.globalIllumination, groups.reflections),
    postProcess: resolvePostProcessScalabilityBudgets(
      groups.shading,
      groups.ambientOcclusion,
      platform,
    ),
  });
  if (limits === undefined) return budget;
  const failure = validateRenderQualityLimits(limits);
  if (failure !== undefined) throw new RangeError(failure);
  const bound = (value: number, limit: number | undefined) =>
    limit === undefined ? value : Math.min(value, limit);
  const shadowBound = (value: number, limit: number | undefined) =>
    limit === undefined || limit === 0 ? value : value === 0 ? limit : Math.min(value, limit);
  const clampedAoLevel = minLevel(groups.ambientOcclusion, limits.ambientOcclusion?.quality);
  const clampedReflLevel = minLevel(groups.reflections, limits.ssr?.quality);
  return Object.freeze({
    resolutionScale: bound(budget.resolutionScale, limits.resolutionScale),
    shadowMapSize: bound(budget.shadowMapSize, limits.shadowMapSize || undefined),
    shadowCascades: bound(budget.shadowCascades, limits.shadowCascades),
    ambientOcclusion: Object.freeze({
      quality: clampedAoLevel,
      resolutionScale: bound(
        budget.ambientOcclusion.resolutionScale,
        limits.ambientOcclusion?.resolutionScale,
      ),
    }),
    ssr: Object.freeze({
      quality: clampedReflLevel,
      resolutionScale: bound(budget.ssr.resolutionScale, limits.ssr?.resolutionScale) as 0.5 | 1,
      hizIterations: bound(budget.ssr.hizIterations, limits.ssr?.hizIterations),
      linearIterations: bound(budget.ssr.linearIterations, limits.ssr?.linearIterations),
      refineSteps: bound(budget.ssr.refineSteps, limits.ssr?.refineSteps),
    }),
    cloudTier,
    cloudSampleScale: bound(budget.cloudSampleScale, limits.cloudSampleScale),
    cloudShadowSamples: shadowBound(budget.cloudShadowSamples, limits.cloudShadowSamples),
    renderPipelineCapacity: (limits.renderPipelineCapacity === undefined
      ? (budget.renderPipelineCapacity ?? 3)
      : Math.min(budget.renderPipelineCapacity ?? 3, limits.renderPipelineCapacity)) as 2 | 3 | 4,
    lumen: resolveLumenScalabilityBudgets(groups.globalIllumination, clampedReflLevel),
    postProcess: resolvePostProcessScalabilityBudgets(groups.shading, clampedAoLevel, platform),
  });
}

/** The AO group is a ceiling on both profile and camera requests, including Forward GTAO via SSAO. */
export function qualityAllowsAmbientOcclusion(quality: RenderQualityBudgets | undefined): boolean {
  if (quality === undefined) return true;
  if (quality.postProcess !== undefined) {
    return (
      quality.postProcess.ambientOcclusionLevels !== 0 &&
      quality.postProcess.ambientOcclusionMaxQuality > 0
    );
  }
  return quality.ambientOcclusion.quality !== 'low';
}

/** Applies post-process scalability ceilings (platform bloom cap/disable) to an extracted camera. */
export function applyPostProcessQualityBudget<
  T extends {
    readonly bloom?:
      | { readonly enabled?: boolean | undefined; readonly quality?: number | undefined }
      | undefined;
  },
>(camera: T, quality: RenderQualityBudgets | undefined): T {
  const post = quality?.postProcess;
  if (post === undefined || camera.bloom === undefined) return camera;
  if (post.bloomQuality === 0) {
    if (camera.bloom.enabled === false) return camera;
    return { ...camera, bloom: { ...camera.bloom, enabled: false } };
  }
  const cappedQuality = Math.max(3, post.bloomQuality);
  if ((camera.bloom.quality ?? 5) <= cappedQuality) return camera;
  return {
    ...camera,
    bloom: { ...camera.bloom, quality: cappedQuality },
  };
}

/** Preserve authored AO appearance and algorithm; only bound work using the platform scalability table. */
export function applyAmbientOcclusionQuality(
  authored: SsaoParameterConfig,
  budget: RenderQualityBudgets['ambientOcclusion'] | undefined,
  postProcess?: PostProcessScalabilityBudgets,
): SsaoParameterConfig {
  if (budget === undefined) return authored;
  const aoTier =
    postProcess ??
    resolvePostProcessScalabilityTier(RENDER_QUALITY_TO_SCALABILITY_TIER[budget.quality]);
  const ceiling = aoTier.ambientOcclusionLevels === 0 ? 0 : aoTier.ambientOcclusionMaxQuality;
  const maxQuality =
    ceiling === 0
      ? 0
      : authored.maxQuality !== undefined && authored.maxQuality < 0
        ? authored.maxQuality
        : Math.min(authored.maxQuality ?? 100, ceiling);
  const cappedLevels =
    aoTier.ambientOcclusionLevels === 0
      ? (0 as const)
      : aoTier.ambientOcclusionLevels > 0
        ? (Math.min(
            authored.levels ?? aoTier.ambientOcclusionLevels,
            aoTier.ambientOcclusionLevels,
          ) as 0 | 1 | 2 | 3)
        : undefined;
  return {
    ...authored,
    maxQuality,
    ...(cappedLevels !== undefined ? { levels: cappedLevels } : {}),
    ...(authored.method === 'gtao' && budget.resolutionScale <= 0.5
      ? { gtao: { ...authored.gtao, downsample: true } }
      : {}),
  };
}

function viewQualityBudgets(
  groups: RenderQualityGroups,
  limits: RenderQualityLimits | undefined,
  sceneShortSide: number | undefined,
  mobileForward: boolean,
  mobileAtmosphere: boolean,
  platform: ScalabilityPlatform,
): RenderQualityBudgets {
  const budget = resolveRenderQualityBudgets(groups, limits, platform);
  return sceneShortSide === undefined && !mobileForward && !mobileAtmosphere
    ? budget
    : Object.freeze({
        ...budget,
        ...(mobileAtmosphere ? { fastAerialDepth: 4 as const } : {}),
        ...(mobileForward ? { defaultDirectionalShadowFilter: 'pcfMobile3' as const } : {}),
        ...(sceneShortSide !== undefined && sceneShortSide > 0 ? { sceneShortSide } : {}),
        resolutionScale:
          sceneShortSide === undefined ? budget.resolutionScale : (limits?.resolutionScale ?? 1),
      });
}

function volumetricFogForQuality(
  source: RenderProfile,
  level: RenderQualityGroups['volumetrics'],
): NonNullable<RenderProfile['volumetricFog']> {
  const fog = resolveVolumetricFogProfile(source);
  return {
    quality: fog.quality === 'low' || level === 'low' ? 'low' : 'high',
    depth: levelIndex(level) >= 2 ? fog.depth : 48,
    tileSize: fog.tileSize === 16 || level === 'low' ? 16 : 4,
  };
}

function mobileAtmosphereSettings(source: RenderProfile): NonNullable<RenderProfile['atmosphere']> {
  return {
    ...source.atmosphere,
    aerialPerspectiveQuality: source.atmosphere?.aerialPerspectiveQuality ?? 'fast',
    sampleCountMaxPerSlice: source.atmosphere?.sampleCountMaxPerSlice ?? 1,
  };
}

function defaultAntialiasForQuality(source: RenderProfile, shading: RenderQualityLevel): number {
  if (source.defaultAntialias !== undefined) return source.defaultAntialias;
  if (levelIndex(shading) >= 2) {
    return source.directOutput === true
      ? source.renderPath === 'forward'
        ? ANTIALIAS_MSAA
        : ANTIALIAS_NONE
      : ANTIALIAS_TSR;
  }
  if (shading === 'medium') {
    return source.renderPath === 'forward'
      ? source.directOutput === true
        ? ANTIALIAS_MSAA
        : ANTIALIAS_MSAA_FXAA
      : ANTIALIAS_FXAA;
  }
  return ANTIALIAS_NONE;
}

function ambientOcclusionEnabledForQuality(
  source: RenderProfile,
  quality: RenderQualityBudgets,
  mobileForward: boolean,
): boolean {
  return (
    source.ambientOcclusion.enabled &&
    qualityAllowsAmbientOcclusion(quality) &&
    source.directOutput !== true &&
    !(mobileForward && source.forwardPrepass === false)
  );
}

function contactShadowsOverrideForQuality(
  shadows: RenderQualityGroups['shadows'],
): { readonly contactShadows: false } | Record<string, never> {
  return shadows === 'off' || shadows === 'low' ? { contactShadows: false } : {};
}

/** The native profile is derived from current author inputs, never the preceding tier. */
export function renderProfileForQuality(
  authored: RenderProfile | undefined,
  groups: RenderQualityGroups,
  limits?: RenderQualityLimits,
  sceneShortSide?: number,
  platformOrMobile: boolean | ScalabilityPlatform = false,
): RenderProfile {
  const platform = normalizeScalabilityPlatform(platformOrMobile);
  const mobile = isMobileScalabilityPlatform(platform);
  const source = authored ?? renderProfileForRequirements({}, mobile);
  const mobileForward = mobile && source.renderPath === 'forward';
  // UE Android and IOS EffectsQuality 0..3 share the same fast AP volume.
  const mobileAtmosphere = mobile && source.atmosphereLutModel !== 'ue5-desktop';
  const quality = viewQualityBudgets(
    groups,
    limits,
    sceneShortSide,
    mobileForward,
    mobileAtmosphere,
    platform,
  );
  const gi = source.gi;
  const lowForward =
    source.renderPath === 'forward' && groups.shading === 'low' && groups.resolution === 'low';
  const aoEnabled = ambientOcclusionEnabledForQuality(source, quality, mobileForward);
  return {
    ...source,
    ...contactShadowsOverrideForQuality(groups.shadows),
    ...(mobileAtmosphere
      ? {
          atmosphere: mobileAtmosphereSettings(source),
        }
      : {}),
    quality,
    ...(mobileForward
      ? { forwardPrepass: source.forwardPrepass ?? 'auto' }
      : lowForward
        ? { forwardPrepass: false }
        : {}),
    ambientOcclusion: source.ambientOcclusion.enabled
      ? {
          ...applyAmbientOcclusionQuality(
            source.ambientOcclusion,
            quality.ambientOcclusion,
            quality.postProcess,
          ),
          enabled: aoEnabled,
        }
      : source.ambientOcclusion,
    subsurfaceQuality:
      source.subsurfaceQuality === 'low' || groups.shading === 'low' ? 'low' : 'high',
    defaultAntialias: defaultAntialiasForQuality(source, groups.shading),
    volumetricFog: volumetricFogForQuality(source, groups.volumetrics),
    ...resolveProfileGiEntry(gi, groups, quality),
  };
}

function resolveProfileGiEntry(
  gi: RenderProfile['gi'],
  groups: RenderQualityGroups,
  quality: RenderQualityBudgets,
): { readonly gi?: NonNullable<RenderProfile['gi']> } {
  if (gi === undefined) {
    return groups.globalIllumination === 'off' ? { gi: { mode: 'off' as const } } : {};
  }
  return {
    gi: resolveGiQuality(gi, groups.globalIllumination, quality.ssr.quality ?? groups.reflections),
  };
}

function clampOptionalMin(authored: number | undefined, ceiling: number): number {
  return Math.min(authored ?? ceiling, ceiling);
}

function clampOptionalMax(authored: number | undefined, floor: number): number {
  return Math.max(authored ?? floor, floor);
}

function clampDynamicBlasBudget(authored: number | undefined, ceiling: number): number {
  if (ceiling <= 0) return authored ?? 0;
  if (authored !== undefined && authored > 0) return Math.min(authored, ceiling);
  return ceiling;
}

function resolveGiSurfaceCacheFields(
  gi: Extract<NonNullable<RenderProfile['gi']>, { readonly mode: 'lumen-hwrt' }>,
  budget: LumenScalabilityBudgets,
) {
  const gather: 'irradiance-field' | 'screen-probe' =
    budget.gather === 'irradiance-field'
      ? 'irradiance-field'
      : (gi.gather ?? (budget.gather === 'off' ? 'screen-probe' : budget.gather));
  return {
    gather,
    surfaceCacheAtlasSize: clampOptionalMin(gi.surfaceCacheAtlasSize, budget.surfaceCacheAtlasSize),
    surfaceCacheMaxLightsPerTile: clampOptionalMin(
      gi.surfaceCacheMaxLightsPerTile,
      budget.surfaceCacheMaxLightsPerTile,
    ) as 1 | 2 | 4 | 8 | 16 | 32,
    surfaceCacheMaxCapturesPerFrame: clampOptionalMin(
      gi.surfaceCacheMaxCapturesPerFrame,
      budget.surfaceCacheMaxCapturesPerFrame,
    ),
    radiosityEnabled: gi.radiosityEnabled === false ? false : budget.radiosityEnabled,
    radiosityUpdateFactor: clampOptionalMax(gi.radiosityUpdateFactor, budget.radiosityUpdateFactor),
    rcTraceBudget: clampOptionalMin(gi.rcTraceBudget, budget.rcTraceBudget),
    spDownsampleFactor: clampOptionalMax(gi.spDownsampleFactor, budget.spDownsampleFactor) as
      | 8
      | 16
      | 32,
    spTracingOctahedronResolution: clampOptionalMin(
      gi.spTracingOctahedronResolution,
      budget.spTracingOctahedronResolution,
    ) as 8 | 16,
    spNumAdaptiveProbes: (gi.spNumAdaptiveProbes ?? budget.spNumAdaptiveProbes) as 4 | 8 | 16,
    rcProbeResolution: clampOptionalMin(gi.rcProbeResolution, budget.rcProbeResolution) as 16 | 32,
    cardTexelDensityScale: clampOptionalMin(gi.cardTexelDensityScale, budget.cardTexelDensityScale),
    cardMinResolution: (gi.cardMinResolution ?? budget.cardMinResolution) as 2 | 4,
    cardMaxResolution: clampOptionalMin(gi.cardMaxResolution, budget.cardMaxResolution) as
      | 256
      | 512,
    cardClipSphereRadius:
      budget.cardClipSphereRadius > 0
        ? clampOptionalMin(
            gi.cardClipSphereRadius && gi.cardClipSphereRadius > 0
              ? gi.cardClipSphereRadius
              : undefined,
            budget.cardClipSphereRadius,
          )
        : (gi.cardClipSphereRadius ?? 0.0),
    directLightingUpdateFactor: clampOptionalMax(
      gi.directLightingUpdateFactor,
      budget.directLightingUpdateFactor,
    ) as 32 | 64 | 128,
    radiosityProbeSpacing: clampOptionalMax(
      gi.radiosityProbeSpacing,
      budget.radiosityProbeSpacing,
    ) as 4 | 8,
    radiosityHemisphereProbeResolution: clampOptionalMin(
      gi.radiosityHemisphereProbeResolution,
      budget.radiosityHemisphereProbeResolution,
    ) as 3 | 4,
    shortRangeAoDownsampleFactor: clampOptionalMax(
      gi.shortRangeAoDownsampleFactor,
      budget.shortRangeAoDownsampleFactor,
    ) as 1 | 2,
    shortRangeAoSliceCount: clampOptionalMin(
      gi.shortRangeAoSliceCount,
      budget.shortRangeAoSliceCount,
    ) as 1 | 2,
    shortRangeAoBentNormal:
      gi.shortRangeAoBentNormal === false ? false : budget.shortRangeAoBentNormal,
    shortRangeAoHardwareRayTracing:
      gi.shortRangeAoHardwareRayTracing ?? budget.shortRangeAoHardwareRayTracing ?? false,
    tvGridPixelSize: clampOptionalMax(gi.tvGridPixelSize, budget.tvGridPixelSize) as 32 | 64 | 128,
    tvSpatialFilter: gi.tvSpatialFilter === false ? false : budget.tvSpatialFilter,
    tvTraceFromVolume: gi.tvTraceFromVolume === false ? false : budget.tvTraceFromVolume,
    tvRcGridRes: clampOptionalMin(gi.tvRcGridRes, budget.tvRcGridRes ?? 24) as 12 | 24,
    tvRcProbeResolution: clampOptionalMin(
      gi.tvRcProbeResolution,
      budget.tvRcProbeResolution ?? 8,
    ) as 8 | 16,
    tvRcTraceBudget: clampOptionalMin(gi.tvRcTraceBudget, budget.tvRcTraceBudget ?? 100),
    tvTracingOctRes: clampOptionalMin(gi.tvTracingOctRes, budget.tvTracingOctRes ?? 3) as 3 | 4,
  };
}

function resolveGiReflectionAndRtFields(
  gi: Extract<NonNullable<RenderProfile['gi']>, { readonly mode: 'lumen-hwrt' }>,
  budget: LumenScalabilityBudgets,
) {
  return {
    reflectionsEnabled: gi.reflectionsEnabled === false ? false : budget.reflectionsEnabled,
    reflectionsDownsampleFactor: clampOptionalMax(
      gi.reflectionsDownsampleFactor,
      budget.reflectionsDownsampleFactor,
    ) as 1 | 2,
    maxReflectionRoughness: clampOptionalMin(
      gi.maxReflectionRoughness,
      budget.maxReflectionRoughness,
    ),
    maxReflectionBounces: Math.min(
      64,
      Math.max(
        1,
        Math.round(clampOptionalMin(gi.maxReflectionBounces, budget.maxReflectionBounces)),
      ),
    ),
    lightingMode: budget.hitLightingAllowed
      ? (gi.lightingMode ?? budget.lightingMode)
      : ('surface-cache' as const),
    secondaryReflectionsAllowed:
      gi.secondaryReflectionsAllowed === false ? false : budget.secondaryReflectionsAllowed,
    reflMaxRoughnessForFoliage: clampOptionalMin(
      gi.reflMaxRoughnessForFoliage,
      budget.reflMaxRoughnessForFoliage,
    ),
    reflFrontLayerEnable:
      gi.reflFrontLayerEnable !== undefined
        ? gi.reflFrontLayerEnable && budget.frontLayerReflectionsAllowed
        : budget.reflFrontLayerEnable,
    tlasBuildMode: gi.tlasBuildMode ?? budget.tlasBuildMode,
    skeletalMeshCards: gi.skeletalMeshCards === false ? false : budget.skeletalMeshCards,
    rtSkinningEnabled: gi.rtSkinningEnabled === false ? false : budget.rtSkinningEnabled,
    maxDynamicBlasUpdatesPerFrame: clampDynamicBlasBudget(
      gi.maxDynamicBlasUpdatesPerFrame,
      budget.maxDynamicBlasUpdatesPerFrame,
    ),
  };
}

/**
 * Resolves UE 5.9.0 Lumen HWRT GI + Reflections scalability budgets onto a `RenderProfile['gi']`.
 * Replaces the legacy `raysPerProbe`-only clamp with the full `BaseScalability.ini` matrix.
 */
export function resolveGiQuality(
  gi: NonNullable<RenderProfile['gi']>,
  level: LumenScalabilityTier,
  reflectionsLevel: LumenReflectionScalabilityTier = 'high',
): NonNullable<RenderProfile['gi']> {
  if (level === 'off' || level === 'low' || gi.mode === 'off') return { mode: 'off' };
  const budget = resolveLumenScalabilityBudgets(level, reflectionsLevel);
  return {
    ...gi,
    ...resolveGiSurfaceCacheFields(gi, budget),
    ...resolveGiReflectionAndRtFields(gi, budget),
  };
}

export function textureMipSkipForQuality(
  level: RenderQualityLevel,
  limits?: RenderQualityLimits,
): number {
  return Math.max(level === 'low' ? 2 : level === 'medium' ? 1 : 0, limits?.textureMipSkip ?? 0);
}

const BUDGET_KEYS = [
  'sceneShortSide',
  'resolutionScale',
  'shadowMapSize',
  'shadowCascades',
  'defaultDirectionalShadowFilter',
  'fastAerialDepth',
  'ambientOcclusion',
  'ssr',
  'cloudTier',
  'cloudSampleScale',
  'cloudShadowSamples',
  'renderPipelineCapacity',
  'lumen',
  'postProcess',
];
const AO_LIMIT_KEYS = ['quality', 'resolutionScale'];
const SSR_LIMIT_KEYS = [
  'quality',
  'resolutionScale',
  'hizIterations',
  'linearIterations',
  'refineSteps',
];
const isUnitFraction = (n: number) => Number.isFinite(n) && n > 0 && n <= 1;
const isIntIn = (n: number, min: number, max: number) =>
  Number.isInteger(n) && n >= min && n <= max;
const hasOnlyKeys = (value: unknown, allowed: readonly string[]) =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).every((key) => allowed.includes(key));

/** Reject malformed native budget data before any graph or resource consumes it. */
export function validateRenderQualityBudgets(
  value: RenderQualityBudgets | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || !value.ambientOcclusion || !value.ssr)
    return 'Render quality requires complete typed budgets';
  if (!hasOnlyKeys(value, BUDGET_KEYS)) return 'Render quality contains an unknown budget';
  if (
    (value.sceneShortSide !== undefined && !isIntIn(value.sceneShortSide, 1, 0xffffffff)) ||
    !isUnitFraction(value.resolutionScale) ||
    !isIntIn(value.shadowMapSize, 0, 16384) ||
    (value.fastAerialDepth !== undefined && value.fastAerialDepth !== 4) ||
    (value.defaultDirectionalShadowFilter !== undefined &&
      value.defaultDirectionalShadowFilter !== 'pcfMobile3') ||
    !isIntIn(value.shadowCascades, 0, 4)
  )
    return 'Render quality has invalid resolution or shadow budgets';
  return validateSamplingBudgets(value);
}

function validateSamplingBudgets(value: RenderQualityBudgets): string | undefined {
  if (
    !QUALITY_LEVELS.includes(value.ambientOcclusion.quality) ||
    !isUnitFraction(value.ambientOcclusion.resolutionScale)
  )
    return 'Render quality has invalid AO budgets';
  if (
    (value.ssr.quality !== undefined && !QUALITY_LEVELS.includes(value.ssr.quality)) ||
    ![0.5, 1].includes(value.ssr.resolutionScale) ||
    !isIntIn(value.ssr.hizIterations, 1, 64) ||
    !isIntIn(value.ssr.linearIterations, 1, 1024) ||
    !isIntIn(value.ssr.refineSteps, 1, 5)
  )
    return 'Render quality has invalid SSR budgets';
  if (
    (value.cloudTier !== undefined && !isIntIn(value.cloudTier, 0, 4)) ||
    !isUnitFraction(value.cloudSampleScale) ||
    !isIntIn(value.cloudShadowSamples, 0, 64)
  )
    return 'Render quality has invalid cloud budgets';
  if (
    value.renderPipelineCapacity !== undefined &&
    ![2, 3, 4].includes(value.renderPipelineCapacity)
  )
    return 'Render quality has invalid renderPipelineCapacity budget';
  if (value.lumen !== undefined) {
    const lumenFailure = validateLumenScalabilityBudgets(value.lumen);
    if (lumenFailure !== undefined) return lumenFailure;
  }
  if (value.postProcess !== undefined)
    return validatePostProcessScalabilityBudgets(value.postProcess);
  return undefined;
}

const POST_PROCESS_BUDGET_KEYS = [
  'tier',
  'eyeAdaptationQuality',
  'bloomQuality',
  'bloomScreenPercentage',
  'tonemapperQuality',
  'lutSize',
  'lutShaper',
  'lightShaftQuality',
  'motionBlurQuality',
  'ambientOcclusionLevels',
  'ambientOcclusionMaxQuality',
  'ambientOcclusionMipLevelFactor',
  'ambientOcclusionRadiusScale',
  'gtaoNumAngles',
  'aoMultiBounce',
  'defaultLocalExposureContrastScale',
];

function isValidPostProcessCoreFields(post: PostProcessScalabilityBudgets): boolean {
  return (
    [0, 1, 2, 3, 4].includes(post.tier) &&
    [1, 2].includes(post.eyeAdaptationQuality) &&
    [0, 1, 2, 3, 4, 5].includes(post.bloomQuality) &&
    Number.isFinite(post.bloomScreenPercentage) &&
    post.bloomScreenPercentage > 0 &&
    post.bloomScreenPercentage <= 100 &&
    [0, 1, 2, 3, 4, 5].includes(post.tonemapperQuality) &&
    (post.defaultLocalExposureContrastScale === undefined ||
      (Number.isFinite(post.defaultLocalExposureContrastScale) &&
        post.defaultLocalExposureContrastScale >= 0 &&
        post.defaultLocalExposureContrastScale <= 1))
  );
}

function isValidPostProcessAuxFields(post: PostProcessScalabilityBudgets): boolean {
  return (
    [32, 64].includes(post.lutSize) &&
    typeof post.lutShaper === 'boolean' &&
    [0, 1].includes(post.lightShaftQuality) &&
    [0, 3, 4].includes(post.motionBlurQuality) &&
    [-1, 0, 1, 2, 3].includes(post.ambientOcclusionLevels) &&
    [0, 60, 100].includes(post.ambientOcclusionMaxQuality) &&
    Number.isFinite(post.ambientOcclusionMipLevelFactor) &&
    post.ambientOcclusionMipLevelFactor >= 0 &&
    post.ambientOcclusionMipLevelFactor <= 100 &&
    Number.isFinite(post.ambientOcclusionRadiusScale) &&
    post.ambientOcclusionRadiusScale >= 0.1 &&
    post.ambientOcclusionRadiusScale <= 15 &&
    [2, 4].includes(post.gtaoNumAngles) &&
    typeof post.aoMultiBounce === 'boolean'
  );
}

function validatePostProcessScalabilityBudgets(
  post: PostProcessScalabilityBudgets,
): string | undefined {
  if (
    typeof post !== 'object' ||
    post === null ||
    !hasOnlyKeys(post, POST_PROCESS_BUDGET_KEYS) ||
    !isValidPostProcessCoreFields(post) ||
    !isValidPostProcessAuxFields(post)
  ) {
    return 'Render quality has invalid post-process scalability budgets';
  }
  return undefined;
}

const LUMEN_BUDGET_KEYS = [
  'gather',
  'surfaceCacheAtlasSize',
  'surfaceCacheMaxLightsPerTile',
  'surfaceCacheMaxCapturesPerFrame',
  'radiosityEnabled',
  'radiosityUpdateFactor',
  'rcTraceBudget',
  'reflectionsEnabled',
  'maxReflectionRoughness',
  'maxReflectionBounces',
  'hitLightingAllowed',
  'lightingMode',
  'waterReflectionsAllowed',
  'frontLayerReflectionsAllowed',
  'secondaryReflectionsAllowed',
  'rtSkinningEnabled',
  'maxDynamicBlasUpdatesPerFrame',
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
];

function isValidLumenSurfaceCacheBudgets(lumen: LumenScalabilityBudgets): boolean {
  const validAtlas =
    isIntIn(lumen.surfaceCacheAtlasSize, 128, 4096) && lumen.surfaceCacheAtlasSize % 128 === 0;
  const validLights =
    lumen.surfaceCacheMaxLightsPerTile === 4 || lumen.surfaceCacheMaxLightsPerTile === 8;
  const validDirect =
    lumen.directLightingUpdateFactor === 32 ||
    lumen.directLightingUpdateFactor === 64 ||
    lumen.directLightingUpdateFactor === 128;
  const validDensity =
    Number.isFinite(lumen.cardTexelDensityScale) &&
    lumen.cardTexelDensityScale > 0 &&
    lumen.cardTexelDensityScale <= 1000;
  const validClip = Number.isFinite(lumen.cardClipSphereRadius) && lumen.cardClipSphereRadius >= 0;
  return (
    validAtlas &&
    validLights &&
    validDirect &&
    validDensity &&
    validClip &&
    isIntIn(lumen.surfaceCacheMaxCapturesPerFrame, 1, 1024) &&
    (lumen.cardMinResolution === 2 || lumen.cardMinResolution === 4) &&
    (lumen.cardMaxResolution === 256 || lumen.cardMaxResolution === 512) &&
    typeof lumen.skeletalMeshCards === 'boolean'
  );
}

function isValidLumenRadiosityAndRcBudgets(lumen: LumenScalabilityBudgets): boolean {
  return (
    (lumen.radiosityUpdateFactor === 64 || lumen.radiosityUpdateFactor === 128) &&
    typeof lumen.radiosityEnabled === 'boolean' &&
    isIntIn(lumen.rcTraceBudget, 8, 1024) &&
    (lumen.rcProbeResolution === 16 || lumen.rcProbeResolution === 32) &&
    (lumen.radiosityProbeSpacing === 4 || lumen.radiosityProbeSpacing === 8) &&
    (lumen.radiosityHemisphereProbeResolution === 3 ||
      lumen.radiosityHemisphereProbeResolution === 4)
  );
}

function isValidLumenGatherBudgets(lumen: LumenScalabilityBudgets): boolean {
  const validGather =
    lumen.gather === 'off' ||
    lumen.gather === 'irradiance-field' ||
    lumen.gather === 'screen-probe';
  const validSpDown =
    lumen.spDownsampleFactor === 8 ||
    lumen.spDownsampleFactor === 16 ||
    lumen.spDownsampleFactor === 32;
  const validSpAdapt =
    lumen.spNumAdaptiveProbes === 4 ||
    lumen.spNumAdaptiveProbes === 8 ||
    lumen.spNumAdaptiveProbes === 16;
  return (
    validGather &&
    validSpDown &&
    validSpAdapt &&
    (lumen.spTracingOctahedronResolution === 8 || lumen.spTracingOctahedronResolution === 16) &&
    isValidLumenRadiosityAndRcBudgets(lumen)
  );
}

function isValidLumenTvRcBudgets(lumen: LumenScalabilityBudgets): boolean {
  return (
    (lumen.tvTraceFromVolume === undefined || typeof lumen.tvTraceFromVolume === 'boolean') &&
    (lumen.tvRcGridRes === undefined || lumen.tvRcGridRes === 12 || lumen.tvRcGridRes === 24) &&
    (lumen.tvRcProbeResolution === undefined ||
      lumen.tvRcProbeResolution === 8 ||
      lumen.tvRcProbeResolution === 16) &&
    (lumen.tvRcTraceBudget === undefined || isIntIn(lumen.tvRcTraceBudget, 8, 1024)) &&
    (lumen.tvTracingOctRes === undefined ||
      lumen.tvTracingOctRes === 3 ||
      lumen.tvTracingOctRes === 4)
  );
}

function isValidLumenAoAndTvBudgets(lumen: LumenScalabilityBudgets): boolean {
  return (
    (lumen.shortRangeAoDownsampleFactor === 1 || lumen.shortRangeAoDownsampleFactor === 2) &&
    (lumen.shortRangeAoSliceCount === 1 || lumen.shortRangeAoSliceCount === 2) &&
    typeof lumen.shortRangeAoBentNormal === 'boolean' &&
    (lumen.shortRangeAoHardwareRayTracing === undefined ||
      typeof lumen.shortRangeAoHardwareRayTracing === 'boolean') &&
    (lumen.tvGridPixelSize === 32 ||
      lumen.tvGridPixelSize === 64 ||
      lumen.tvGridPixelSize === 128) &&
    typeof lumen.tvSpatialFilter === 'boolean' &&
    isValidLumenTvRcBudgets(lumen)
  );
}

function isValidLumenReflectionFlags(lumen: LumenScalabilityBudgets): boolean {
  return (
    typeof lumen.reflectionsEnabled === 'boolean' &&
    typeof lumen.hitLightingAllowed === 'boolean' &&
    typeof lumen.waterReflectionsAllowed === 'boolean' &&
    typeof lumen.frontLayerReflectionsAllowed === 'boolean' &&
    typeof lumen.secondaryReflectionsAllowed === 'boolean' &&
    typeof lumen.reflFrontLayerEnable === 'boolean' &&
    typeof lumen.rtSkinningEnabled === 'boolean'
  );
}

function isValidLumenReflectionAndRtBudgets(lumen: LumenScalabilityBudgets): boolean {
  const validRough =
    Number.isFinite(lumen.maxReflectionRoughness) &&
    lumen.maxReflectionRoughness >= 0 &&
    lumen.maxReflectionRoughness <= 1;
  const validFoliageRough =
    Number.isFinite(lumen.reflMaxRoughnessForFoliage) &&
    lumen.reflMaxRoughnessForFoliage >= 0 &&
    lumen.reflMaxRoughnessForFoliage <= 1;
  const validLighting =
    lumen.lightingMode === 'surface-cache' || lumen.lightingMode === 'hit-lighting-for-reflections';
  const validBuildMode =
    lumen.tlasBuildMode === 'fast-build' || lumen.tlasBuildMode === 'fast-trace';
  return (
    validRough &&
    validFoliageRough &&
    validLighting &&
    validBuildMode &&
    isValidLumenReflectionFlags(lumen) &&
    (lumen.reflectionsDownsampleFactor === 1 || lumen.reflectionsDownsampleFactor === 2) &&
    isIntIn(lumen.maxReflectionBounces, 1, 64) &&
    isIntIn(lumen.maxDynamicBlasUpdatesPerFrame, 0, 1_000_000)
  );
}

function validateLumenScalabilityBudgets(lumen: LumenScalabilityBudgets): string | undefined {
  if (typeof lumen !== 'object' || lumen === null || !hasOnlyKeys(lumen, LUMEN_BUDGET_KEYS))
    return 'Render quality has invalid Lumen scalability budgets';
  return isValidLumenSurfaceCacheBudgets(lumen) &&
    isValidLumenGatherBudgets(lumen) &&
    isValidLumenAoAndTvBudgets(lumen) &&
    isValidLumenReflectionAndRtBudgets(lumen)
    ? undefined
    : 'Render quality has invalid Lumen scalability budgets';
}

const HIGH_GROUPS: RenderQualityGroups = {
  resolution: 'high',
  shadows: 'high',
  ambientOcclusion: 'high',
  reflections: 'high',
  globalIllumination: 'high',
  volumetrics: 'high',
  textures: 'high',
  shading: 'high',
};

export function validateRenderQualityLimits(limits: RenderQualityLimits): string | undefined {
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits))
    return 'Render quality limits must be data';
  if ('cloudTier' in limits)
    return 'A cloud tier is a volumetrics group selection, not a quality limit';
  if ('fastAerialDepth' in limits) return 'A platform volume depth is not a quality limit';
  if ('defaultDirectionalShadowFilter' in limits) return 'A shadow filter is not a quality limit';
  const { textureMipSkip, ...budgets } = limits;
  if (textureMipSkip !== undefined) {
    try {
      assertTextureMipSkip(textureMipSkip);
    } catch {
      return 'Render quality textureMipSkip is invalid';
    }
  }
  const defaults = resolveRenderQualityBudgets(HIGH_GROUPS);
  if (limits.ambientOcclusion !== undefined && !hasOnlyKeys(limits.ambientOcclusion, AO_LIMIT_KEYS))
    return 'Render quality AO limits contain unsupported fields';
  if (limits.ssr !== undefined && !hasOnlyKeys(limits.ssr, SSR_LIMIT_KEYS))
    return 'Render quality SSR limits contain unsupported fields';
  return validateRenderQualityBudgets({
    ...defaults,
    ...budgets,
    ambientOcclusion: { ...defaults.ambientOcclusion, ...limits.ambientOcclusion },
    ssr: { ...defaults.ssr, ...limits.ssr },
  });
}
