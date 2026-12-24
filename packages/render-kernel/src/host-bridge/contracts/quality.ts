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
}

/** Explicit project/device ceilings, composed with tier budgets using the stricter value. */
export type RenderQualityLimits = Partial<
  Omit<
    RenderQualityBudgets,
    | 'ambientOcclusion'
    | 'ssr'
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
  });
  if (limits === undefined) return budget;
  const failure = validateRenderQualityLimits(limits);
  if (failure !== undefined) throw new RangeError(failure);
  const bound = (value: number, limit: number | undefined) =>
    limit === undefined ? value : Math.min(value, limit);
  const shadowBound = (value: number, limit: number | undefined) =>
    limit === undefined || limit === 0 ? value : value === 0 ? limit : Math.min(value, limit);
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
      quality: minLevel(groups.reflections, limits.ssr?.quality),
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
    ...(gi === undefined
      ? groups.globalIllumination === 'off'
        ? { gi: { mode: 'off' as const } }
        : {}
      : { gi: resolveGiQuality(gi, groups.globalIllumination) }),
  };
}

function resolveGiQuality(
  gi: NonNullable<RenderProfile['gi']>,
  level: OptionalQualityLevel,
): NonNullable<RenderProfile['gi']> {
  if (level === 'off') return { mode: 'off' };
  if (level === 'high' || gi.mode === 'off') return gi;
  const maxRays = level === 'low' ? 1 : 2;
  const raysPerProbe = Math.min(gi.raysPerProbe ?? 2, maxRays) as 1 | 2 | 3 | 4;
  return { ...gi, raysPerProbe };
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
  return undefined;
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
