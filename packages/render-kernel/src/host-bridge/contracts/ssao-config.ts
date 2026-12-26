import { err, ok, type RenderPipelineAsset, type Result } from '@forgeax/engine-types';
import { PostProcessError } from './post-process-errors.js';
export const SSAO_DEFAULT_RADIUS = 2;
export const SSAO_DEFAULT_BIAS = 3;
export const SSAO_DEFAULT_INTENSITY = 0.5;
export const SSAO_DEFAULT_QUALITY = 50;
export const SSAO_DEFAULT_MIP_LEVEL_FACTOR = 0.5;
export const DEFAULT_AMBIENT_OCCLUSION_METHOD = 'ssao';

/** Clamps authored AO intensity to the physically valid `[0, 1]` range. */
export function clampAmbientOcclusionIntensity(intensity: number): number {
  if (!Number.isFinite(intensity)) return SSAO_DEFAULT_INTENSITY;
  return Math.max(0, Math.min(1, intensity));
}

/**
 * Resolves effective AO quality percentage (`0..100`) from authored quality and scalability ceiling
 * (aligned with UE 5.9.0 `FSSAOHelper::GetAmbientOcclusionQualityRT`).
 * Negative `maxQuality` enforces `clamp(-maxQuality, 0, 100)`; non-negative caps `quality`.
 */
export function resolveAmbientOcclusionEffectiveQuality(
  quality: number | 'low' | 'medium' | 'high' | undefined,
  maxQuality = 100,
): number {
  const numericQuality =
    typeof quality === 'number' && Number.isFinite(quality)
      ? Math.max(0, Math.min(100, quality))
      : quality === 'low'
        ? 25
        : quality === 'high'
          ? 100
          : SSAO_DEFAULT_QUALITY;
  const ceiling = Number.isFinite(maxQuality) ? maxQuality : 100;
  if (ceiling < 0) return Math.max(0, Math.min(100, -ceiling));
  return Math.max(0, Math.min(100, Math.min(ceiling, numericQuality)));
}

/**
 * Maps effective AO quality (`0..100`) to shader quality permutation `0..4`
 * (aligned with UE 5.9.0 `FSSAOHelper::GetAmbientOcclusionShaderLevel`).
 * Default `50` maps to level `2` (2 steps + normal-aware quad blur).
 */
export function resolveAmbientOcclusionShaderLevel(effectiveQuality: number): 0 | 1 | 2 | 3 | 4 {
  const q = Number.isFinite(effectiveQuality) ? effectiveQuality : SSAO_DEFAULT_QUALITY;
  return ((q > 75 ? 1 : 0) + (q > 55 ? 1 : 0) + (q > 25 ? 1 : 0) + (q > 5 ? 1 : 0)) as
    | 0
    | 1
    | 2
    | 3
    | 4;
}

/**
 * Computes multi-mip SSAO pass count `0..3` from effective quality and optional level override
 * (aligned with UE 5.9.0 `FSSAOHelper::ComputeAmbientOcclusionPassCount`).
 */
export function resolveAmbientOcclusionPassCount(
  effectiveQuality: number,
  levelsOverride?: number,
  singlePassOnly = false,
): 0 | 1 | 2 | 3 {
  if (!Number.isFinite(effectiveQuality) || effectiveQuality <= 0 || levelsOverride === 0) return 0;
  if (singlePassOnly) {
    if (levelsOverride !== undefined && levelsOverride >= 0) {
      return Math.min(1, Math.floor(levelsOverride)) as 0 | 1;
    }
    return 1;
  }
  if (levelsOverride !== undefined && levelsOverride >= 0) {
    return Math.min(3, Math.floor(levelsOverride)) as 0 | 1 | 2 | 3;
  }
  return (1 + (effectiveQuality > 70 ? 1 : 0) + (effectiveQuality > 35 ? 1 : 0)) as 1 | 2 | 3;
}
export type AmbientOcclusionSettings = NonNullable<
  NonNullable<RenderPipelineAsset['config']>['ambientOcclusion']
>;
export type SsaoParameterConfig = Omit<AmbientOcclusionSettings, 'enabled'>;
type LegacySsaoProgramOptions = {
  readonly [K in 'sampleCount' | 'thickness' | 'distanceExponent']?: number;
} & { readonly [K in 'distanceFallOff' | 'resolutionScale']?: number } & {
  readonly method?: 'ssao' | 'gtao' | undefined;
};
type SsaoProgramConfig = Omit<SsaoParameterConfig, 'method'> & LegacySsaoProgramOptions;
export const GTAO_SAMPLE_COUNTS = { low: 4, medium: 10, high: 16 } as const;
export const SSAO_DEFAULT_THICKNESS = 1;
export const SSAO_DEFAULT_DISTANCE_EXPONENT = 1;
export const SSAO_DEFAULT_DISTANCE_FALL_OFF = 1;
export const SSAO_DEFAULT_RESOLUTION_SCALE = 1;
export const SSAO_SAMPLE_COUNTS = { low: 16, medium: 32, high: 64 } as const;
type ResolvedSsaoParameters = Readonly<
  Record<
    | 'maxQuality'
    | 'power'
    | 'fadeDistance'
    | 'fadeRadius'
    | 'mipBlend'
    | 'mipScale'
    | 'mipThreshold'
    | 'sampleCount'
    | 'radius'
    | 'bias'
    | 'intensity'
    | 'thickness'
    | 'distanceExponent'
    | 'distanceFallOff'
    | 'resolutionScale',
    number
  >
> & {
  readonly quality: NonNullable<SsaoParameterConfig['quality']>;
  readonly radiusInWorldSpace: boolean;
  readonly gtao: Required<NonNullable<SsaoParameterConfig['gtao']>>;
  readonly levels: SsaoParameterConfig['levels'];
  readonly method: NonNullable<SsaoProgramConfig['method']>;
};
export const GTAO_DEFAULTS = {
  useNormals: false,
  downsample: false,
  spatialFilter: true,
  temporalFilter: true,
  filterWidth: 5,
  numAngles: 2,
  thicknessBlend: 0.5,
  falloffEnd: 2,
  temporalBlendWeight: 0.1,
} as const satisfies ResolvedSsaoParameters['gtao'];
export const AO_APPEARANCE_DEFAULTS = {
  intensity: SSAO_DEFAULT_INTENSITY,
  power: 2,
  fadeDistance: 80,
  fadeRadius: 50,
} as const;
const GTAO_PARAMETER_KEYS = Object.keys(GTAO_DEFAULTS) as (keyof typeof GTAO_DEFAULTS)[];
function getGtaoParameters(config: SsaoParameterConfig['gtao']): ResolvedSsaoParameters['gtao'] {
  const out: Record<string, unknown> = { ...GTAO_DEFAULTS };
  if (config !== undefined)
    for (const key of GTAO_PARAMETER_KEYS) if (config[key] !== undefined) out[key] = config[key];
  return out as ResolvedSsaoParameters['gtao'];
}
function resolveLegacySampleCount(
  config: SsaoProgramConfig | undefined,
  method: ResolvedSsaoParameters['method'],
  quality: ResolvedSsaoParameters['quality'],
): number {
  const counts = method === 'gtao' ? GTAO_SAMPLE_COUNTS : SSAO_SAMPLE_COUNTS;
  return config?.sampleCount ?? counts[typeof quality === 'number' ? 'high' : quality];
}
export function getSsaoParameters(config: SsaoProgramConfig | undefined): ResolvedSsaoParameters {
  const method = config?.method ?? DEFAULT_AMBIENT_OCCLUSION_METHOD;
  const quality = config?.quality ?? 50;
  return {
    method,
    levels: config?.levels,
    gtao: getGtaoParameters(config?.gtao),
    maxQuality: config?.maxQuality ?? 100,
    power: config?.power ?? AO_APPEARANCE_DEFAULTS.power,
    fadeDistance: config?.fadeDistance ?? AO_APPEARANCE_DEFAULTS.fadeDistance,
    fadeRadius: config?.fadeRadius ?? AO_APPEARANCE_DEFAULTS.fadeRadius,
    radiusInWorldSpace: config?.radiusInWorldSpace ?? false,
    mipBlend: config?.mipBlend ?? 0.6,
    mipScale: config?.mipScale ?? 1.7,
    mipThreshold: config?.mipThreshold ?? 0.01,
    sampleCount: resolveLegacySampleCount(config, method, quality),
    radius: config?.radius ?? SSAO_DEFAULT_RADIUS,
    bias: config?.bias ?? SSAO_DEFAULT_BIAS,
    intensity: config?.intensity ?? AO_APPEARANCE_DEFAULTS.intensity,
    thickness: config?.thickness ?? SSAO_DEFAULT_THICKNESS,
    distanceExponent: config?.distanceExponent ?? SSAO_DEFAULT_DISTANCE_EXPONENT,
    distanceFallOff: config?.distanceFallOff ?? SSAO_DEFAULT_DISTANCE_FALL_OFF,
    resolutionScale: config?.resolutionScale ?? SSAO_DEFAULT_RESOLUTION_SCALE,
    quality,
  };
}
function ssaoErr(
  paramName: string,
  value: unknown,
  code:
    | 'ssao-parameter-invalid'
    | 'ssao-radius-non-positive'
    | 'ssao-bias-negative' = 'ssao-parameter-invalid',
): PostProcessError {
  return code === 'ssao-parameter-invalid'
    ? new PostProcessError({ code, detail: { paramName, value } })
    : new PostProcessError({ code, detail: { paramName, value: value as number } });
}
function invalidSsaoSampling(resolved: ResolvedSsaoParameters): PostProcessError | undefined {
  if (
    !Number.isInteger(resolved.sampleCount) ||
    resolved.sampleCount < 1 ||
    resolved.sampleCount > 64
  )
    return ssaoErr('sampleCount', resolved.sampleCount);
  for (const [paramName, min, max] of [
    ['thickness', 0, Number.POSITIVE_INFINITY],
    ['distanceExponent', 0, Number.POSITIVE_INFINITY],
    ['distanceFallOff', 0, 1],
    ['resolutionScale', 0.25, 1],
  ] as const) {
    const value = resolved[paramName];
    if (!Number.isFinite(value) || value < min || value > max) return ssaoErr(paramName, value);
  }
  return undefined;
}
export function resolveSsaoParameters(
  config: SsaoProgramConfig | undefined,
): Result<ResolvedSsaoParameters, PostProcessError> {
  const resolved = getSsaoParameters(config);
  if (resolved.method !== 'ssao' && resolved.method !== 'gtao')
    return err(ssaoErr('method', resolved.method));
  if (!Number.isFinite(resolved.radius) || resolved.radius <= 0)
    return err(ssaoErr('radius', resolved.radius, 'ssao-radius-non-positive'));
  if (!Number.isFinite(resolved.bias) || resolved.bias < 0)
    return err(ssaoErr('bias', resolved.bias, 'ssao-bias-negative'));
  if (
    !Number.isFinite(resolved.intensity) ||
    resolved.intensity < 0 ||
    (typeof resolved.quality === 'number'
      ? !Number.isFinite(resolved.quality) || resolved.quality < 0 || resolved.quality > 100
      : !Object.hasOwn(SSAO_SAMPLE_COUNTS, resolved.quality))
  ) {
    const paramName =
      !Number.isFinite(resolved.intensity) || resolved.intensity < 0 ? 'intensity' : 'quality';
    return err(ssaoErr(paramName, resolved[paramName]));
  }
  const failure =
    invalidSsaoFilterSettings(config) ??
    (config?.gtao === undefined ? undefined : invalidGtaoSettings(resolved.gtao)) ??
    invalidSsaoSampling(resolved);
  return failure === undefined ? ok(resolved) : err(failure);
}
function invalidSsaoFilterSettings(
  config: SsaoProgramConfig | undefined,
): PostProcessError | undefined {
  for (const [name, min, max] of [
    ['power', 0, 100],
    ['maxQuality', -100, 100],
    ['fadeDistance', 0.01, Number.MAX_VALUE],
    ['fadeRadius', 0.01, Number.MAX_VALUE],
    ['mipBlend', 0, 1],
    ['mipScale', 0.001, 10],
    ['mipThreshold', 0, 1],
  ] as const) {
    const value = config?.[name];
    if (value !== undefined && (!Number.isFinite(value) || value < min || value > max))
      return ssaoErr(name, value);
  }
  const levels = config?.levels;
  if (levels !== undefined && ![0, 1, 2, 3].includes(levels)) return ssaoErr('levels', levels);
  return undefined;
}
function invalidGtaoSettings(gtao: ResolvedSsaoParameters['gtao']): PostProcessError | undefined {
  for (const name of ['useNormals', 'downsample', 'spatialFilter', 'temporalFilter'] as const)
    if (typeof gtao[name] !== 'boolean') return ssaoErr(`gtao.${name}`, gtao[name]);
  for (const [name, min, max] of [
    ['filterWidth', 4, 5],
    ['numAngles', 1, 16],
    ['thicknessBlend', 0, 1],
    ['falloffEnd', 0.01, Number.MAX_VALUE],
    ['temporalBlendWeight', 0.01, 1],
  ] as const) {
    const value = gtao[name];
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      ((name === 'filterWidth' || name === 'numAngles') && !Number.isInteger(value))
    )
      return ssaoErr(`gtao.${name}`, value);
  }
  return undefined;
}
const STANDARD_AO_FIELDS = [
  'enabled',
  'method',
  'radius',
  'bias',
  'intensity',
  'quality',
  'maxQuality',
  'levels',
  'power',
  'fadeDistance',
  'fadeRadius',
  'radiusInWorldSpace',
  'mipBlend',
  'mipScale',
  'mipThreshold',
  'gtao',
] as const satisfies readonly (keyof AmbientOcclusionSettings)[];
const STANDARD_AO_KEYS = new Set<string>(STANDARD_AO_FIELDS);
const GTAO_KEYS = new Set<string>(GTAO_PARAMETER_KEYS);
export function hasStandardAoKeys(config: AmbientOcclusionSettings): boolean {
  return (
    Object.keys(config).every((name) => STANDARD_AO_KEYS.has(name)) &&
    (config.method === undefined || config.method === 'ssao' || config.method === 'gtao') &&
    (config.radiusInWorldSpace === undefined || typeof config.radiusInWorldSpace === 'boolean') &&
    (config.gtao === undefined ||
      (config.method === 'gtao' &&
        typeof config.gtao === 'object' &&
        config.gtao !== null &&
        !Array.isArray(config.gtao) &&
        Object.keys(config.gtao).every((name) => GTAO_KEYS.has(name))))
  );
}
export function migrateSavedAmbientOcclusion(value: unknown, oldRoute = false): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>,
    direct = source.directLightingStrength;
  if (
    direct !== undefined &&
    (typeof direct !== 'number' || !Number.isFinite(direct) || direct < 0 || direct > 1)
  )
    return value;
  const legacyFields = [
    'application',
    'sceneColorStrength',
    'directLightingStrength',
    'sampleCount',
    'resolutionScale',
    'thickness',
    'distanceExponent',
    'distanceFallOff',
  ];
  const legacy =
    oldRoute ||
    source.method === 'spiral-ssao' ||
    legacyFields.some((field) => Object.hasOwn(source, field));
  if (!legacy) return value;
  const settings = { ...source };
  for (const field of [...legacyFields, 'radius', 'bias', 'intensity']) delete settings[field];
  if (settings.method === 'spiral-ssao') settings.method = 'ssao';
  if (settings.quality === 'low') settings.quality = 25;
  if (settings.quality === 'medium') settings.quality = 50;
  if (settings.quality === 'high') settings.quality = 100;
  return settings;
}
