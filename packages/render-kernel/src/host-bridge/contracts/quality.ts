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
  'cloudMode0Model',
  'realtimeSkyCapture',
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
        ? mobileForward
          ? { ...DEFAULT_STANDARD_PROFILE.ambientOcclusion, enabled: false }
          : DEFAULT_STANDARD_PROFILE.ambientOcclusion
        : {
            ...ambientOcclusion,
            enabled: ambientOcclusion.enabled === undefined ? true : ambientOcclusion.enabled,
          },
  };
}

export type RenderQualityLevel = 'low' | 'medium' | 'high';
type OptionalQualityLevel = 'off' | RenderQualityLevel;
export type LumenScalabilityTier = 'off' | RenderQualityLevel | 'ultra';
export type LumenReflectionScalabilityTier = RenderQualityLevel | 'ultra';
export type LumenTlasBuildMode = 'fast-build' | 'fast-trace';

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
  readonly maxReflectionBounces: 1 | 2;
  readonly hitLightingAllowed: boolean;
  readonly lightingMode: 'surface-cache' | 'hit-lighting-for-reflections';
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
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.GridPixelSize` (`64` low/med, `32` high/ultra). */
  readonly tvGridPixelSize: 32 | 64;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.SpatialFilter` (`false` low, `true` med/high/ultra). */
  readonly tvSpatialFilter: boolean;
  /** UE 5.9.0 `r.Lumen.Reflections.MaxRoughnessToTraceForFoliage` (`0.2` med, `0.4` high/ultra). */
  readonly reflMaxRoughnessForFoliage: number;
  /** UE 5.9.0 `r.Lumen.TranslucencyReflections.FrontLayer.Enable` (`false` low/med/high, `true` ultra). */
  readonly reflFrontLayerEnable: boolean;
  /** UE 5.9.0 `r.RayTracing.Scene.BuildMode` (`'fast-build'` @0..@2, `'fast-trace'` @3/Ultra). */
  readonly tlasBuildMode: LumenTlasBuildMode;
  /** UE 5.9.0 `r.MeshCardRepresentation.SkeletalMesh` (`false` low, `true` med/high/ultra). */
  readonly skeletalMeshCards: boolean;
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
  readonly cloudSampleScale: number;
  readonly cloudShadowSamples: number;
  readonly renderPipelineCapacity?: 2 | 3 | 4;
  readonly lumen?: LumenScalabilityBudgets;
}

/** Explicit project/device ceilings, composed with tier budgets using the stricter value. */
export type RenderQualityLimits = Partial<
  Omit<
    RenderQualityBudgets,
    | 'ambientOcclusion'
    | 'ssr'
    | 'lumen'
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

const QUALITY_LEVELS = ['low', 'medium', 'high'] as const;
const levelIndex = (level: RenderQualityLevel) => QUALITY_LEVELS.indexOf(level);
const minLevel = (a: RenderQualityLevel, b: RenderQualityLevel | undefined) =>
  b !== undefined && levelIndex(b) < levelIndex(a) ? b : a;

const LUMEN_GI_TIER_TABLE = {
  off: Object.freeze({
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
    tvGridPixelSize: 64 as const,
    tvSpatialFilter: false,
    tlasBuildMode: 'fast-build' as const,
    skeletalMeshCards: false,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@1 (Medium in UE -> low in ForgeAX)
  low: Object.freeze({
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
    tvGridPixelSize: 64 as const,
    tvSpatialFilter: false,
    tlasBuildMode: 'fast-build' as const,
    skeletalMeshCards: false,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@2 (High in UE -> medium in ForgeAX)
  medium: Object.freeze({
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
    tvGridPixelSize: 64 as const,
    tvSpatialFilter: true,
    tlasBuildMode: 'fast-build' as const,
    skeletalMeshCards: true,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@3 (Epic in UE -> high in ForgeAX)
  high: Object.freeze({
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
    tvGridPixelSize: 32 as const,
    tvSpatialFilter: true,
    tlasBuildMode: 'fast-trace' as const,
    skeletalMeshCards: true,
  }),
  // UE 5.9.0 GlobalIlluminationQuality@Cine (Cinematic -> ultra)
  ultra: Object.freeze({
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
    tvGridPixelSize: 32 as const,
    tvSpatialFilter: true,
    tlasBuildMode: 'fast-trace' as const,
    skeletalMeshCards: true,
  }),
} as const;

const LUMEN_REFL_TIER_TABLE = {
  // UE 5.9.0 ReflectionQuality@0/@1: r.Lumen.Reflections.Allow=0
  low: Object.freeze({
    reflectionsEnabled: false,
    reflectionsDownsampleFactor: 2 as const,
    maxReflectionRoughness: 0.25,
    maxReflectionBounces: 1 as const,
    secondaryReflectionsAllowed: false,
    reflMaxRoughnessForFoliage: 0.2,
    reflFrontLayerEnable: false,
  }),
  // UE 5.9.0 ReflectionQuality@2: Reflections.Allow=1, DownsampleFactor=2, FrontLayer.Allow=0
  medium: Object.freeze({
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 2 as const,
    maxReflectionRoughness: 0.25,
    maxReflectionBounces: 1 as const,
    secondaryReflectionsAllowed: false,
    reflMaxRoughnessForFoliage: 0.2,
    reflFrontLayerEnable: false,
  }),
  // UE 5.9.0 ReflectionQuality@3: Reflections.Allow=1, DownsampleFactor=1, FrontLayer.Allow=1, Enable=0
  high: Object.freeze({
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 1 as const,
    maxReflectionRoughness: 0.4,
    maxReflectionBounces: 2 as const,
    secondaryReflectionsAllowed: true,
    reflMaxRoughnessForFoliage: 0.4,
    reflFrontLayerEnable: false,
  }),
  // UE 5.9.0 ReflectionQuality@Cine: FrontLayer.Enable=1
  ultra: Object.freeze({
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 1 as const,
    maxReflectionRoughness: 0.4,
    maxReflectionBounces: 2 as const,
    secondaryReflectionsAllowed: true,
    reflMaxRoughnessForFoliage: 0.4,
    reflFrontLayerEnable: true,
  }),
} as const;

/** Resolves the full UE 5.9.0 Lumen HWRT GI + Reflections scalability budget table. */
export function resolveLumenScalabilityBudgets(
  giLevel: LumenScalabilityTier,
  reflectionsLevel: LumenReflectionScalabilityTier = 'high',
): LumenScalabilityBudgets {
  const giTier = LUMEN_GI_TIER_TABLE[giLevel];
  const reflTier = LUMEN_REFL_TIER_TABLE[reflectionsLevel];
  return Object.freeze({
    ...giTier,
    reflectionsEnabled: giLevel !== 'off' && reflTier.reflectionsEnabled,
    reflectionsDownsampleFactor: reflTier.reflectionsDownsampleFactor,
    maxReflectionRoughness: reflTier.maxReflectionRoughness,
    maxReflectionBounces: reflTier.maxReflectionBounces,
    secondaryReflectionsAllowed: giLevel !== 'off' && reflTier.secondaryReflectionsAllowed,
    reflMaxRoughnessForFoliage: reflTier.reflMaxRoughnessForFoliage,
    reflFrontLayerEnable: giLevel !== 'off' && reflTier.reflFrontLayerEnable,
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
    readonly maxReflectionBounces?: 1 | 2 | undefined;
    readonly secondaryReflectionsAllowed?: boolean | undefined;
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
    readonly tvGridPixelSize?: 32 | 64 | undefined;
    readonly tvSpatialFilter?: boolean | undefined;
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
    tvGridPixelSize: scalability.tvGridPixelSize,
    tvSpatialFilter: scalability.tvSpatialFilter,
    reflMaxRoughnessForFoliage: scalability.reflMaxRoughnessForFoliage,
    reflFrontLayerEnable: scalability.reflFrontLayerEnable,
    tlasBuildMode: scalability.tlasBuildMode,
    skeletalMeshCards: scalability.skeletalMeshCards,
    ...Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined)),
  } as T;
}

export function resolveRenderQualityBudgets(
  groups: RenderQualityGroups,
  limits?: RenderQualityLimits,
): RenderQualityBudgets {
  const resolution = levelIndex(groups.resolution);
  const shadow = groups.shadows === 'off' ? 0 : levelIndex(groups.shadows) + 1;
  const reflection = levelIndex(groups.reflections);
  const volume = levelIndex(groups.volumetrics);
  const shading = levelIndex(groups.shading);
  const renderPipelineCapacity: 2 | 3 = resolution === 2 && shading === 2 ? 3 : 2;
  const budget: RenderQualityBudgets = Object.freeze({
    resolutionScale: [0.5, 0.75, 1][resolution] ?? 1,
    shadowMapSize: [0, 512, 1024, 2048][shadow] ?? 2048,
    shadowCascades: [0, 1, 2, 4][shadow] ?? 4,
    ambientOcclusion: Object.freeze({
      quality: groups.ambientOcclusion,
      resolutionScale: groups.ambientOcclusion === 'high' ? 1 : 0.5,
    }),
    ssr: Object.freeze({
      quality: groups.reflections,
      resolutionScale: reflection === 2 ? (1 as const) : (0.5 as const),
      hizIterations: [16, 32, 64][reflection] ?? 64,
      linearIterations: [256, 512, 1024][reflection] ?? 1024,
      refineSteps: [3, 4, 5][reflection] ?? 5,
    }),
    cloudSampleScale: [0.5, 0.75, 1][volume] ?? 1,
    cloudShadowSamples: [4, 8, 0][volume] ?? 0,
    renderPipelineCapacity,
    lumen: resolveLumenScalabilityBudgets(groups.globalIllumination, groups.reflections),
  });
  if (limits === undefined) return budget;
  const failure = validateRenderQualityLimits(limits);
  if (failure !== undefined) throw new RangeError(failure);
  const bound = (value: number, limit: number | undefined) =>
    limit === undefined ? value : Math.min(value, limit);
  const shadowBound = (value: number, limit: number | undefined) =>
    limit === undefined || limit === 0 ? value : value === 0 ? limit : Math.min(value, limit);
  const clampedReflLevel = minLevel(groups.reflections, limits.ssr?.quality);
  return Object.freeze({
    resolutionScale: bound(budget.resolutionScale, limits.resolutionScale),
    shadowMapSize: bound(budget.shadowMapSize, limits.shadowMapSize || undefined),
    shadowCascades: bound(budget.shadowCascades, limits.shadowCascades),
    ambientOcclusion: Object.freeze({
      quality: minLevel(budget.ambientOcclusion.quality, limits.ambientOcclusion?.quality),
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
    cloudSampleScale: bound(budget.cloudSampleScale, limits.cloudSampleScale),
    cloudShadowSamples: shadowBound(budget.cloudShadowSamples, limits.cloudShadowSamples),
    renderPipelineCapacity: (limits.renderPipelineCapacity === undefined
      ? (budget.renderPipelineCapacity ?? 3)
      : Math.min(budget.renderPipelineCapacity ?? 3, limits.renderPipelineCapacity)) as 2 | 3 | 4,
    lumen: resolveLumenScalabilityBudgets(groups.globalIllumination, clampedReflLevel),
  });
}

/** The AO group is a ceiling on both profile and camera requests, including Forward GTAO via SSAO. */
export function qualityAllowsAmbientOcclusion(quality: RenderQualityBudgets | undefined): boolean {
  return quality?.ambientOcclusion.quality !== 'low';
}

/** Preserve authored AO appearance and algorithm; only bound its declared work. */
export function applyAmbientOcclusionQuality(
  authored: SsaoParameterConfig,
  budget: RenderQualityBudgets['ambientOcclusion'] | undefined,
): SsaoParameterConfig {
  if (budget === undefined) return authored;
  const ceiling = { low: 25, medium: 55, high: 100 }[budget.quality];
  return {
    ...authored,
    maxQuality: Math.min(authored.maxQuality ?? 100, ceiling),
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
): RenderQualityBudgets {
  const budget = resolveRenderQualityBudgets(groups, limits);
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
    depth: level === 'high' ? fog.depth : 48,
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
  if (shading === 'high') {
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
  mobile = false,
): RenderProfile {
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
          ...applyAmbientOcclusionQuality(source.ambientOcclusion, quality.ambientOcclusion),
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
  };
}

function resolveGiReflectionAndRtFields(
  gi: Extract<NonNullable<RenderProfile['gi']>, { readonly mode: 'lumen-hwrt' }>,
  budget: LumenScalabilityBudgets,
) {
  return {
    reflectionsEnabled: gi.reflectionsEnabled === false ? false : budget.reflectionsEnabled,
    maxReflectionRoughness: clampOptionalMin(
      gi.maxReflectionRoughness,
      budget.maxReflectionRoughness,
    ),
    maxReflectionBounces: clampOptionalMin(gi.maxReflectionBounces, budget.maxReflectionBounces) as
      | 1
      | 2,
    lightingMode: budget.hitLightingAllowed
      ? (gi.lightingMode ?? budget.lightingMode)
      : ('surface-cache' as const),
    secondaryReflectionsAllowed:
      gi.secondaryReflectionsAllowed === false ? false : budget.secondaryReflectionsAllowed,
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
  if (level === 'off' || gi.mode === 'off') return { mode: 'off' };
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
  'cloudSampleScale',
  'cloudShadowSamples',
  'renderPipelineCapacity',
  'lumen',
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
  if (!isUnitFraction(value.cloudSampleScale) || !isIntIn(value.cloudShadowSamples, 0, 64))
    return 'Render quality has invalid cloud budgets';
  if (
    value.renderPipelineCapacity !== undefined &&
    ![2, 3, 4].includes(value.renderPipelineCapacity)
  )
    return 'Render quality has invalid renderPipelineCapacity budget';
  if (value.lumen !== undefined) return validateLumenScalabilityBudgets(value.lumen);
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
  'tvGridPixelSize',
  'tvSpatialFilter',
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

function isValidLumenAoAndTvBudgets(lumen: LumenScalabilityBudgets): boolean {
  return (
    (lumen.shortRangeAoDownsampleFactor === 1 || lumen.shortRangeAoDownsampleFactor === 2) &&
    (lumen.shortRangeAoSliceCount === 1 || lumen.shortRangeAoSliceCount === 2) &&
    typeof lumen.shortRangeAoBentNormal === 'boolean' &&
    (lumen.tvGridPixelSize === 32 || lumen.tvGridPixelSize === 64) &&
    typeof lumen.tvSpatialFilter === 'boolean'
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
  const validBools =
    typeof lumen.reflectionsEnabled === 'boolean' &&
    typeof lumen.hitLightingAllowed === 'boolean' &&
    typeof lumen.secondaryReflectionsAllowed === 'boolean' &&
    typeof lumen.reflFrontLayerEnable === 'boolean' &&
    typeof lumen.rtSkinningEnabled === 'boolean';
  return (
    validRough &&
    validFoliageRough &&
    validLighting &&
    validBuildMode &&
    validBools &&
    (lumen.reflectionsDownsampleFactor === 1 || lumen.reflectionsDownsampleFactor === 2) &&
    (lumen.maxReflectionBounces === 1 || lumen.maxReflectionBounces === 2) &&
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
