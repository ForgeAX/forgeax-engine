import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
  AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
  DEFAULT_WHITE_TEMPERATURE,
} from '@forgeax/engine-shader/kernel-frame';
import {
  type AssetHandle,
  ClippingContractError,
  type ClippingOptions,
  type ClippingPlane,
  err,
  getAdmittedParamSchemaInterface,
  MAX_CLIPPING_PLANES,
  type MeshAsset,
  normalizeClippingPlanes,
  ok,
  type ParamSchemaEntry,
  type Result,
  type TextureFormat,
} from '@forgeax/engine-types';
import { BLOOM_QUALITY_HIGH, BLOOM_QUALITY_LOW, BLOOM_QUALITY_MEDIUM } from '../../core-index.js';
import { createGpuUiRaster as createKernelGpuUiRaster, type UiRetire } from '../ui-raster.js';
import type { Antialias } from './color-space.js';
import {
  ResourceInvalidValueError,
  SpawnLightInvalidBoundsError,
} from './error-component-validation.js';
import {
  CameraViewInvalidError,
  LensEffectsInvalidParameterError,
  LensFlareInvalidParameterError,
  LightShaftsInvalidParameterError,
  RendererContractFailureError,
  ShadowInvalidConfigError,
  VolumeDensityShapeMismatchError,
  type VolumeError,
  VolumeInvalidBoundsError,
  VolumeInvalidParametersError,
  VolumeOwnerBudgetExceededError,
} from './render-errors.js';

export type { UiRetire };
export const createRenderGpuUiRaster = (o: Parameters<typeof createKernelGpuUiRaster>[0]) =>
  createKernelGpuUiRaster({
    ...o,
    createContractError: (d) => new RendererContractFailureError('draw', `UI raster: ${d}`),
  });

export const SHADOW_ATLAS_DEFAULT_LAYERS = 4;

export interface PointShadowSnapshotLike {
  readonly shadowAtlasLayer: number;
}
export type PointShadowInspection = Readonly<
  Record<
    'requested' | 'admitted' | 'shadowed' | 'shadowAtlasOccupancy' | 'shadowAtlasCapacity',
    number
  >
> & {
  readonly status: 'unavailable' | 'inactive' | 'ready' | 'over-budget';
};
export function inspectPointShadow(
  snapshots: readonly PointShadowSnapshotLike[],
  shadowAtlasCapacity: number,
): PointShadowInspection {
  const requested = snapshots.length;
  const admitted = snapshots.reduce(
    (count, s) =>
      s.shadowAtlasLayer >= 0 && s.shadowAtlasLayer < shadowAtlasCapacity ? count + 1 : count,
    0,
  );
  const status =
    requested === 0
      ? ('inactive' as const)
      : requested > shadowAtlasCapacity || admitted !== requested
        ? ('over-budget' as const)
        : ('ready' as const);
  return Object.freeze({
    status,
    requested,
    admitted,
    shadowed: admitted,
    shadowAtlasOccupancy: admitted,
    shadowAtlasCapacity,
  });
}

export type CapsuleShadowFallbackReason =
  | 'forward-path'
  | 'forward-direct-output'
  | 'forward-prepass-disabled'
  | 'pose-unavailable'
  | 'not-skinned'
  | 'no-shadow-capsules'
  | 'no-shadow-caster-pass'
  | 'no-directional-shadow';
export type CapsuleShadowInspection = Readonly<
  Record<
    'requested' | 'admitted' | 'capsuleCount' | 'droppedCapsules' | 'tileCount' | 'tileOverflow',
    number
  >
> & {
  readonly fallbacks: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>>;
};

// === Camera contract ===
export type CameraProjection = 'perspective' | 'orthographic' | 'asymmetric-fov';
export const CAMERA_PROJECTION_PERSPECTIVE = 0;
export const CAMERA_PROJECTION_ORTHOGRAPHIC = 1;
export const CAMERA_PROJECTION_ASYMMETRIC_FOV = 2;
export type CameraExposure =
  | { readonly kind: 'manual'; readonly multiplier: number }
  | {
      readonly kind: 'auto';
      readonly fallback: number;
      readonly compensationEv?: number;
      readonly minBrightness: number;
      readonly maxBrightness: number;
      readonly rates: readonly [up: number, down: number];
    };
export const CAMERA_EXPOSURE_MODE_MANUAL = 0;
export const CAMERA_EXPOSURE_MODE_AUTO = 1;
export const CAMERA_TEMPERATURE_MIN = 1000;
export const CAMERA_TEMPERATURE_MAX = 40000;
export const CAMERA_TINT_MIN = -1;
export const CAMERA_TINT_MAX = 1;
export type CameraErrorCode =
  | 'camera-exposure-invalid'
  | 'camera-color-grading-invalid'
  | 'camera-exposure-mode-invalid'
  | 'camera-tonemap-invalid'
  | 'camera-antialias-invalid'
  | 'camera-bloom-invalid'
  | 'camera-transparency-invalid'
  | 'camera-projection-invalid';
export type CameraErrorDetail = Readonly<Record<'field' | 'expected', string>> & {
  readonly actual: number | string;
};
export class CameraError<Code extends CameraErrorCode = CameraErrorCode> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
  readonly detail: CameraErrorDetail;
  constructor(code: Code, field: string, actual: number | string, expected: string, hint: string) {
    super(`${code}: ${field}=${String(actual)}; expected ${expected}`);
    this.name = 'CameraError';
    this.code = code;
    this.expected = expected;
    this.hint = hint;
    this.detail = Object.freeze({ field, actual, expected });
  }
}
function actualValue(value: unknown): number | string {
  if (typeof value === 'number' || typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
export function createCameraError<Code extends CameraErrorCode>(
  code: Code,
  field: string,
  actual: unknown,
  expected: string,
  hint: string,
): CameraError<Code> {
  return new CameraError(code, field, actualValue(actual), expected, hint);
}
function validateAutoCameraExposure(
  exposure: Extract<CameraExposure, { readonly kind: 'auto' }>,
): CameraExposure {
  const compensationEv = exposure.compensationEv ?? AUTO_EXPOSURE_DEFAULT_BIAS_EV;
  const min = exposure.minBrightness;
  const max = exposure.maxBrightness;
  const [up, down] = exposure.rates;
  if (
    !(Number.isFinite(exposure.fallback) && exposure.fallback > 0) ||
    !Number.isFinite(compensationEv) ||
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min > max ||
    !Number.isFinite(up) ||
    !Number.isFinite(down) ||
    up < 0 ||
    down < 0
  ) {
    throw createCameraError(
      'camera-exposure-invalid',
      'auto',
      JSON.stringify(exposure),
      'finite fallback/compensation, an ordered range, and non-negative rates',
      'inspect fallback, compensationEv, minBrightness, maxBrightness, and rates before rebuilding the camera',
    );
  }
  return exposure.compensationEv === undefined ? { ...exposure, compensationEv } : exposure;
}
export function validateCameraExposure(exposure: CameraExposure): CameraExposure {
  if (typeof exposure !== 'object' || exposure === null) {
    throw createCameraError(
      'camera-exposure-invalid',
      'value',
      exposure,
      'an object with kind manual or auto',
      'choose one member of the CameraExposure union',
    );
  }
  if (exposure.kind === 'manual') {
    if (!Number.isFinite(exposure.multiplier) || exposure.multiplier < 0) {
      throw createCameraError(
        'camera-exposure-invalid',
        'multiplier',
        exposure.multiplier,
        'a finite non-negative number',
        'set Camera.exposure to a finite non-negative manual multiplier',
      );
    }
    return exposure;
  }
  if (exposure.kind === 'auto') {
    return validateAutoCameraExposure(exposure);
  }
  throw createCameraError(
    'camera-exposure-invalid',
    'kind',
    (exposure as { readonly kind?: unknown }).kind,
    "'manual' or 'auto'",
    'choose one member of the CameraExposure union',
  );
}
function assertCameraRange(
  code: CameraErrorCode,
  field: string,
  value: number,
  min: number,
  max: number,
  hint = `set Camera.${field} to a finite value in [${min}, ${max}]`,
): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw createCameraError(code, field, value, `a finite value in [${min}, ${max}]`, hint);
  }
}
export function validateCameraColorGrading(
  temperature: number,
  tint: number,
  colorLutStrength: number,
): void {
  assertCameraRange(
    'camera-color-grading-invalid',
    'temperature',
    temperature,
    CAMERA_TEMPERATURE_MIN,
    CAMERA_TEMPERATURE_MAX,
    'set Camera.temperature to a supported Kelvin value',
  );
  assertCameraRange(
    'camera-color-grading-invalid',
    'tint',
    tint,
    CAMERA_TINT_MIN,
    CAMERA_TINT_MAX,
    'set Camera.tint to a normalized value between -1 and 1',
  );
  assertCameraRange(
    'camera-color-grading-invalid',
    'colorLutStrength',
    colorLutStrength,
    0,
    1,
    'set Camera.colorLutStrength to zero to disable the LUT or a blend in [0, 1]',
  );
}
export function cameraProjectionFromF32(value: number): CameraProjection {
  if (value === CAMERA_PROJECTION_ORTHOGRAPHIC) return 'orthographic';
  if (value === CAMERA_PROJECTION_ASYMMETRIC_FOV) return 'asymmetric-fov';
  return 'perspective';
}
export type Tonemap =
  | 'filmic'
  | 'none'
  | 'reinhard-extended'
  | 'reinhard'
  | 'linear'
  | 'cineon'
  | 'aces-filmic'
  | 'agx'
  | 'neutral';
// Native engine tonemap IDs occupy the low block (`0 = none`, `1 = filmic`, `2..15` reserved).
export const TONEMAP_NONE = TONEMAP_SHADER_MODE.none;
export const TONEMAP_FILMIC = TONEMAP_SHADER_MODE.filmic;
// Compatibility tonemap IDs mapped by `@forgeax/engine/three` start at `16`.
export const TONEMAP_LINEAR = TONEMAP_SHADER_MODE.linear;
export const TONEMAP_REINHARD = TONEMAP_SHADER_MODE.reinhard;
export const TONEMAP_REINHARD_EXTENDED = TONEMAP_SHADER_MODE.reinhardExtended;
export const TONEMAP_CINEON = TONEMAP_SHADER_MODE.cineon;
export const TONEMAP_ACES_FILMIC = TONEMAP_SHADER_MODE.acesFilmic;
export const TONEMAP_AGX = TONEMAP_SHADER_MODE.agx;
export const TONEMAP_NEUTRAL = TONEMAP_SHADER_MODE.neutral;
const U32_TO_TONEMAP = new Map<number, Tonemap>([
  [TONEMAP_FILMIC, 'filmic'],
  [TONEMAP_NONE, 'none'],
  [TONEMAP_REINHARD_EXTENDED, 'reinhard-extended'],
  [TONEMAP_REINHARD, 'reinhard'],
  [TONEMAP_LINEAR, 'linear'],
  [TONEMAP_CINEON, 'cineon'],
  [TONEMAP_ACES_FILMIC, 'aces-filmic'],
  [TONEMAP_AGX, 'agx'],
  [TONEMAP_NEUTRAL, 'neutral'],
]);
export function tonemapFromF32(value: number): Tonemap {
  return U32_TO_TONEMAP.get(value) ?? 'none';
}
export const ANTIALIAS_INHERIT = -1;
export const ANTIALIAS_NONE = 0;
export const ANTIALIAS_FXAA = 1;
export const ANTIALIAS_TAA = 2;
export const ANTIALIAS_MSAA = 3;
export const ANTIALIAS_TEMPORAL_UPSCALER = 4;
export const ANTIALIAS_SMAA = 5;
export const ANTIALIAS_MSAA_FXAA = 6;
export function resolveCameraAntialias(cameraAntialias: number, defaultAntialias?: number): number {
  return cameraAntialias === ANTIALIAS_INHERIT || cameraAntialias < 0
    ? (defaultAntialias ?? ANTIALIAS_NONE)
    : cameraAntialias;
}
const TEMPORAL_UPSCALER_PRESETS = ['low', 'medium', 'high', 'epic'] as const;
export function cameraTemporalUpscalerPreset(quality = -1) {
  if (quality === -1) return undefined;
  const preset = TEMPORAL_UPSCALER_PRESETS[quality];
  if (preset !== undefined) return preset;
  throw createCameraError(
    'camera-antialias-invalid',
    'temporalUpscalerQuality',
    quality,
    '-1 or an integer from 0 to 3',
    'inherit host settings or select low, medium, high or epic TemporalUpscaler',
  );
}
export const TRANSPARENCY_SORTED = 0;
export const TRANSPARENCY_WEIGHTED_BLENDED = 1;
export type BloomEnabled = 'off' | 'on';
export const BLOOM_DISABLED = 0;
export const BLOOM_ENABLED = 1;
export type BloomQuality =
  | typeof BLOOM_QUALITY_LOW
  | typeof BLOOM_QUALITY_MEDIUM
  | typeof BLOOM_QUALITY_HIGH;
export function gaussianBloomTier(tier = -1) {
  if (tier === -1) return undefined;
  if (tier === 0 || tier === 1 || tier === 2 || tier === 3) return tier;
  throw createCameraError(
    'camera-bloom-invalid',
    'bloomGaussianTier',
    tier,
    '-1 or an integer from 0 to 3',
    'choose the regular pyramid or a Gaussian bloom tier',
  );
}
export function bloomQualityFromF32(quality: number): BloomQuality {
  if (
    quality === BLOOM_QUALITY_LOW ||
    quality === BLOOM_QUALITY_MEDIUM ||
    quality === BLOOM_QUALITY_HIGH
  )
    return quality;
  throw createCameraError(
    'camera-bloom-invalid',
    'bloomQuality',
    quality,
    '3, 4 or 5',
    'select Camera Bloom quality low, medium or high',
  );
}
export const CAMERA_BLOOM_INTENSITY_MIN = 0;
export const CAMERA_BLOOM_INTENSITY_MAX = 8;
export const CAMERA_BLOOM_THRESHOLD_MIN = -1;
export const CAMERA_BLOOM_THRESHOLD_MAX = 65504;
export const CAMERA_BLOOM_SMOOTH_WIDTH_MIN = 0;
export const CAMERA_BLOOM_SMOOTH_WIDTH_MAX = 1;
export const CAMERA_BLOOM_RADIUS_MIN = 0;
export const CAMERA_BLOOM_RADIUS_MAX = 1;
export function bloomEnabledFromF32(value: number): BloomEnabled {
  if (value === BLOOM_DISABLED) return 'off';
  if (value === BLOOM_ENABLED) return 'on';
  throw createCameraError(
    'camera-bloom-invalid',
    'bloom',
    value,
    `${BLOOM_DISABLED} or ${BLOOM_ENABLED}`,
    'select Camera bloom off or on',
  );
}
export function validateCameraBloom(
  bloom: number,
  threshold: number,
  intensity: number,
  smoothWidth: number,
  radius: number,
): BloomEnabled {
  const enabled = bloomEnabledFromF32(bloom);
  assertCameraRange(
    'camera-bloom-invalid',
    'bloomThreshold',
    threshold,
    CAMERA_BLOOM_THRESHOLD_MIN,
    CAMERA_BLOOM_THRESHOLD_MAX,
  );
  assertCameraRange(
    'camera-bloom-invalid',
    'bloomIntensity',
    intensity,
    CAMERA_BLOOM_INTENSITY_MIN,
    CAMERA_BLOOM_INTENSITY_MAX,
  );
  assertCameraRange(
    'camera-bloom-invalid',
    'bloomSmoothWidth',
    smoothWidth,
    CAMERA_BLOOM_SMOOTH_WIDTH_MIN,
    CAMERA_BLOOM_SMOOTH_WIDTH_MAX,
  );
  assertCameraRange(
    'camera-bloom-invalid',
    'bloomRadius',
    radius,
    CAMERA_BLOOM_RADIUS_MIN,
    CAMERA_BLOOM_RADIUS_MAX,
  );
  return enabled;
}
export function validateCameraPerspectiveFov(value: number): number {
  const fov = Math.fround(value);
  if (!Number.isFinite(fov) || fov <= 0 || fov >= Math.PI)
    throw createCameraError(
      'camera-projection-invalid',
      'fov',
      value,
      'a finite vertical angle in radians strictly between 0 and Math.PI',
      'convert degrees to radians, for example (74 * Math.PI) / 180',
    );
  return value;
}
export function assertCameraProjectionOffset(value: ArrayLike<number>): void {
  if (
    value.length !== 2 ||
    !Number.isFinite(Math.fround(value[0] ?? Number.NaN)) ||
    !Number.isFinite(Math.fround(value[1] ?? Number.NaN))
  )
    throw createCameraError(
      'camera-projection-invalid',
      'projectionOffset',
      value,
      'two finite Float32 NDC offsets',
      'use [0, 0] for a centered lens or finite X/Y offsets for an off-axis lens',
    );
}
export interface CameraExposureColumnInput {
  exposureMode: number;
  exposure: number;
  compensationEv: number;
  minBrightness: number;
  maxBrightness: number;
  rates: Float32Array;
}
export function cameraExposureFromColumns(input: CameraExposureColumnInput): CameraExposure {
  if (input.exposureMode === CAMERA_EXPOSURE_MODE_MANUAL) {
    return validateCameraExposure({ kind: 'manual', multiplier: input.exposure });
  }
  if (input.exposureMode === CAMERA_EXPOSURE_MODE_AUTO) {
    return validateCameraExposure({
      kind: 'auto',
      fallback: input.exposure,
      compensationEv: input.compensationEv,
      minBrightness: input.minBrightness,
      maxBrightness: input.maxBrightness,
      rates: [input.rates[0] ?? 3, input.rates[1] ?? 1],
    });
  }
  throw createCameraError(
    'camera-exposure-mode-invalid',
    'exposureMode',
    input.exposureMode,
    `${CAMERA_EXPOSURE_MODE_MANUAL} or ${CAMERA_EXPOSURE_MODE_AUTO}`,
    'set Camera.exposureMode to the manual or auto encoding',
  );
}
export function cameraExposureColumns(exposure: CameraExposure): CameraExposureColumnInput {
  const checked = validateCameraExposure(exposure);
  if (checked.kind === 'manual') {
    return {
      exposureMode: CAMERA_EXPOSURE_MODE_MANUAL,
      exposure: checked.multiplier,
      compensationEv: 0,
      minBrightness: AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
      maxBrightness: AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
      rates: new Float32Array([3, 1]),
    };
  }
  return {
    exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
    exposure: checked.fallback,
    compensationEv: checked.compensationEv ?? AUTO_EXPOSURE_DEFAULT_BIAS_EV,
    minBrightness: checked.minBrightness,
    maxBrightness: checked.maxBrightness,
    rates: new Float32Array(checked.rates),
  };
}

// === Component enums, snapshots & validators ===
export const DirectionalShadowFilterValue = Object.freeze({
  pcf1: 1,
  pcf3: 2,
  pcf5: 3,
  pcssMedium: 4,
  pcssHigh: 5,
  pcfVogel: 6,
  pcfSoft: 7,
  pcfMobile3: 8,
} as const);

// Serialized explicit filters, including Vogel, must survive a device change.
export const DirectionalShadowFilterChoice = Object.freeze({
  ...DirectionalShadowFilterValue,
  auto: 255,
} as const);

export function resolveDirectionalShadowFilter(
  value: number,
  fallback: keyof typeof DirectionalShadowFilterValue = 'pcfVogel',
): number {
  return value === DirectionalShadowFilterChoice.auto
    ? DirectionalShadowFilterValue[fallback]
    : value;
}

export const LIGHTING_CHANNELS_DEFAULT = 0xffffffff;
export function validateChannelMask(
  value: number,
  field = 'lightingChannels',
): ResourceInvalidValueError | null {
  return Number.isInteger(value) && value >= 0 && value <= LIGHTING_CHANNELS_DEFAULT
    ? null
    : new ResourceInvalidValueError(`${field} in [0, 0xffffffff]`, 'unsigned 32-bit mask', {
        receivedKey: field,
        receivedMode: value,
      });
}
export interface CameraViewDataLike {
  viewport: Float32Array;
  order: number;
  resolutionScale: number;
  maxRenderShortSide: number;
  updateInterval: number;
  enabled: boolean;
}
export function assertRenderShortSide(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff)
    throw new CameraViewInvalidError(
      'maxRenderShortSide',
      value,
      'an unsigned integer; zero keeps the authored resolution scale',
    );
}
export function assertCameraViewData(view: CameraViewDataLike): void {
  assertRenderShortSide(view.maxRenderShortSide);
  const [x = Number.NaN, y = Number.NaN, w = Number.NaN, h = Number.NaN] = view.viewport;
  if (
    ![x, y, w, h].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    w <= 0 ||
    h <= 0 ||
    x + w > 1.000001 ||
    y + h > 1.000001
  ) {
    throw new CameraViewInvalidError(
      'viewport',
      Array.from(view.viewport),
      'a positive normalized rectangle contained in [0, 1]',
    );
  }
  if (
    !Number.isFinite(view.resolutionScale) ||
    view.resolutionScale <= 0 ||
    view.resolutionScale > 1
  ) {
    throw new CameraViewInvalidError(
      'resolutionScale',
      view.resolutionScale,
      'a finite number in (0, 1]',
    );
  }
  if (!Number.isInteger(view.updateInterval) || view.updateInterval < 1) {
    throw new CameraViewInvalidError('updateInterval', view.updateInterval, 'an integer >= 1');
  }
}
export function cameraViewExtent(view: CameraViewDataLike, width: number, height: number) {
  assertCameraViewData(view);
  const [x = 0, y = 0, w = 1, h = 1] = view.viewport;
  const left = Math.min(width - 1, Math.round(x * width));
  const top = Math.min(height - 1, Math.round(y * height));
  const viewportWidth = Math.min(width - left, Math.max(1, Math.round((x + w) * width) - left));
  const viewportHeight = Math.min(height - top, Math.max(1, Math.round((y + h) * height) - top));
  const scale = Math.min(
    view.resolutionScale,
    view.maxRenderShortSide === 0
      ? 1
      : view.maxRenderShortSide / Math.min(viewportWidth, viewportHeight),
  );
  return {
    x: left,
    y: top,
    width: viewportWidth,
    height: viewportHeight,
    renderWidth: Math.max(1, Math.round(viewportWidth * scale)),
    renderHeight: Math.max(1, Math.round(viewportHeight * scale)),
  };
}
export interface ClippingPlanesDataLike {
  planes: Float32Array;
  count: number;
  intersection: boolean;
  clipShadows: boolean;
  caps: boolean;
}
export function clippingPlanesData(options: ClippingOptions): ClippingPlanesDataLike {
  const normalized = normalizeClippingPlanes(options.planes);
  const planes = new Float32Array(MAX_CLIPPING_PLANES * 4);
  for (const [index, plane] of normalized.entries()) planes.set(plane, index * 4);
  return {
    planes,
    count: normalized.length,
    intersection: options.intersection === true,
    clipShadows: options.clipShadows === true,
    caps: options.caps === true,
  };
}
export function extractClippingPlanes(
  data: ClippingPlanesDataLike | undefined,
): ClippingOptions | undefined {
  if (data === undefined) return undefined;
  if (!Number.isInteger(data.count) || data.count < 0 || data.count > MAX_CLIPPING_PLANES)
    throw new ClippingContractError({ field: 'count', actual: data.count });
  const planes: ClippingPlane[] = [];
  for (let index = 0; index < data.count; index++) {
    const offset = index * 4;
    planes.push([
      data.planes[offset] ?? Number.NaN,
      data.planes[offset + 1] ?? Number.NaN,
      data.planes[offset + 2] ?? Number.NaN,
      data.planes[offset + 3] ?? Number.NaN,
    ]);
  }
  return {
    planes: normalizeClippingPlanes(planes),
    intersection: data.intersection,
    clipShadows: data.clipShadows,
    ...(data.caps ? { caps: true } : {}),
  };
}
export const CUBE_CAMERA_UPDATE_ONCE = 0;
export const CUBE_CAMERA_FACE_ORDER = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'] as const;
export type CubeCameraFace = (typeof CUBE_CAMERA_FACE_ORDER)[number];
export const DepthOfFieldQualityValue = Object.freeze({ low: 0, medium: 1, high: 2 } as const);
export const DepthOfFieldSideValue = Object.freeze({ both: 0, near: 1, far: 2 } as const);
export const FogModeValue = Object.freeze({ exp: 0, exp2: 1, linear: 2 } as const);
export const REFLECTION_PROBE_UPDATE_ONCE = 0;
export const REFLECTION_PROBE_UPDATE_ON_CHANGE = 1;

export interface LensEffectsDataLike {
  vignetteIntensity: number;
  vignetteCosineFourth?: boolean;
  vignetteRadius: number;
  vignetteSoftness: number;
  vignetteColor: Float32Array;
  chromaticAberration: number;
  chromaticAberrationStartOffset: number;
  grainIntensity: number;
  grainSize: number;
}
export type LensEffectsSnapshot = Omit<LensEffectsDataLike, 'vignetteColor'> & {
  readonly vignetteColor: readonly number[];
};
export function resolveLensEffects(
  input: LensEffectsDataLike | undefined,
): Result<LensEffectsSnapshot | undefined, LensEffectsInvalidParameterError> {
  if (input === undefined) return ok(undefined);
  for (const [field, minimum, maximum] of [
    ['vignetteIntensity', 0, 1],
    ['vignetteRadius', 0, 1],
    ['vignetteSoftness', 0.001, 1],
    ['chromaticAberration', 0, 5],
    ['chromaticAberrationStartOffset', 0, 1],
    ['grainIntensity', 0, 1],
    ['grainSize', 1, 8],
  ] as const) {
    const value = input[field];
    if (!Number.isFinite(value) || value < minimum || value > maximum)
      return err(new LensEffectsInvalidParameterError(field, value, minimum, maximum));
  }
  for (const value of input.vignetteColor)
    if (!Number.isFinite(value) || value < 0 || value > 1)
      return err(new LensEffectsInvalidParameterError('vignetteColor', value, 0, 1));
  if (
    input.vignetteIntensity === 0 &&
    input.chromaticAberration === 0 &&
    input.grainIntensity === 0
  )
    return ok(undefined);
  return ok({ ...input, vignetteColor: Array.from(input.vignetteColor) });
}

export interface LensFlareDataLike {
  intensity: number;
  threshold: number;
  bokehSize: number;
  tint: Float32Array;
  ghostTints: Float32Array;
  ghostScales: Float32Array;
}
export type LensFlareSnapshot = Readonly<Record<'intensity' | 'threshold' | 'bokehSize', number>> &
  Readonly<Record<'tint' | 'ghostTints' | 'ghostScales', readonly number[]>>;
export function resolveLensFlare(
  input: LensFlareDataLike | undefined,
): Result<LensFlareSnapshot | undefined, LensFlareInvalidParameterError> {
  if (input === undefined) return ok(undefined);
  for (const [field, minimum, maximum] of [
    ['intensity', 0, 64],
    ['threshold', 0, 65504],
    ['bokehSize', 0.1, 10],
  ] as const) {
    const value = input[field];
    if (!Number.isFinite(value) || value < minimum || value > maximum)
      return err(new LensFlareInvalidParameterError(field, value, minimum, maximum));
  }
  for (const [field, minimum, maximum] of [
    ['tint', 0, 64],
    ['ghostTints', 0, 64],
    ['ghostScales', -8, 8],
  ] as const) {
    for (const value of input[field])
      if (!Number.isFinite(value) || value < minimum || value > maximum)
        return err(new LensFlareInvalidParameterError(field, value, minimum, maximum));
  }
  const ghostTints = Array.from(input.ghostTints);
  const ghostScales = Array.from(input.ghostScales);
  const live = ghostScales.some(
    (scale, ghost) =>
      scale !== 0 &&
      (ghostTints[ghost * 3] ?? 0) +
        (ghostTints[ghost * 3 + 1] ?? 0) +
        (ghostTints[ghost * 3 + 2] ?? 0) >
        0,
  );
  const tint = Array.from(input.tint);
  if (input.intensity === 0 || !live || tint.every((value) => value === 0)) return ok(undefined);
  return ok({
    intensity: input.intensity,
    threshold: input.threshold,
    bokehSize: input.bokehSize,
    tint,
    ghostTints,
    ghostScales,
  });
}

export interface DirectionalLightShafts {
  readonly lightShaftOcclusion: boolean;
  readonly occlusionMaskDarkness: number;
  readonly occlusionDepthRange: number;
  readonly lightShaftBloom: boolean;
  readonly bloomScale: number;
  readonly bloomThreshold: number;
  readonly bloomMaxBrightness: number;
  readonly bloomTint: ArrayLike<number>;
  readonly lightShaftOverrideDirection: ArrayLike<number>;
}

export const DIRECTIONAL_LIGHT_SHAFT_DEFAULTS = Object.freeze({
  lightShaftOcclusion: false,
  occlusionMaskDarkness: 0.05,
  occlusionDepthRange: 1000,
  lightShaftBloom: false,
  bloomScale: 0.2,
  bloomThreshold: 0,
  bloomMaxBrightness: 100,
  bloomTint: Object.freeze([1, 1, 1] as const),
  lightShaftOverrideDirection: Object.freeze([0, 0, 0] as const),
} as const satisfies DirectionalLightShafts);

const DIRECTIONAL_LIGHT_SHAFT_BOUNDS = {
  occlusionMaskDarkness: [0, 1],
  occlusionDepthRange: [0, 1e7],
  bloomScale: [0, 65504],
  bloomThreshold: [0, 65504],
  bloomMaxBrightness: [0, 65504],
} as const;
const DIRECTIONAL_LIGHT_SHAFT_SCALAR_FIELDS = Object.keys(
  DIRECTIONAL_LIGHT_SHAFT_BOUNDS,
) as (keyof typeof DIRECTIONAL_LIGHT_SHAFT_BOUNDS)[];

export function validateDirectionalLightShafts(
  light: DirectionalLightShafts,
): Result<void, LightShaftsInvalidParameterError> {
  for (const field of DIRECTIONAL_LIGHT_SHAFT_SCALAR_FIELDS) {
    const value = light[field];
    const [min, max] = DIRECTIONAL_LIGHT_SHAFT_BOUNDS[field];
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (field === 'occlusionDepthRange' && value === 0)
    )
      return err(new LightShaftsInvalidParameterError(field, value, min, max));
  }
  for (let i = 0; i < 3; i++) {
    const tint = light.bloomTint[i] ?? Number.NaN;
    if (!Number.isFinite(tint) || tint < 0 || tint > 65504)
      return err(new LightShaftsInvalidParameterError('bloomTint', tint, 0, 65504));
    const v = light.lightShaftOverrideDirection[i] ?? Number.NaN;
    if (!Number.isFinite(v))
      return err(
        new LightShaftsInvalidParameterError(
          'lightShaftOverrideDirection',
          v,
          -Number.MAX_VALUE,
          Number.MAX_VALUE,
        ),
      );
  }
  return ok(undefined);
}

export function resolveDirectionalLightShafts(
  input: { [K in keyof DirectionalLightShafts]?: DirectionalLightShafts[K] | undefined },
): Result<DirectionalLightShafts | undefined, LightShaftsInvalidParameterError> {
  if (!input.lightShaftOcclusion && !input.lightShaftBloom) return ok(undefined);
  const fields = DIRECTIONAL_LIGHT_SHAFT_DEFAULTS;
  const light = {
    lightShaftOcclusion: input.lightShaftOcclusion === true && input.occlusionMaskDarkness !== 1,
    occlusionMaskDarkness: input.occlusionMaskDarkness ?? fields.occlusionMaskDarkness,
    occlusionDepthRange: input.occlusionDepthRange ?? fields.occlusionDepthRange,
    lightShaftBloom:
      input.lightShaftBloom === true &&
      input.bloomScale !== 0 &&
      input.bloomMaxBrightness !== 0 &&
      !(input.bloomTint?.[0] === 0 && input.bloomTint[1] === 0 && input.bloomTint[2] === 0),
    bloomScale: input.bloomScale ?? fields.bloomScale,
    bloomThreshold: input.bloomThreshold ?? fields.bloomThreshold,
    bloomMaxBrightness: input.bloomMaxBrightness ?? fields.bloomMaxBrightness,
    bloomTint: input.bloomTint ?? fields.bloomTint,
    lightShaftOverrideDirection:
      input.lightShaftOverrideDirection ?? fields.lightShaftOverrideDirection,
  };
  if (!light.lightShaftOcclusion && !light.lightShaftBloom) return ok(undefined);
  const valid = validateDirectionalLightShafts(light);
  return valid.ok ? ok(light) : valid;
}

// === Light helpers ===
export type LightValidationError = SpawnLightInvalidBoundsError | ShadowInvalidConfigError;
export type LightValidationResult = Result<void, LightValidationError>;
const PCSS_RADIUS_MAX = 0.05;
const [PCSS_PENUMBRA_MIN, PCSS_PENUMBRA_MAX] = [1, 64];
export function validateDirection(
  componentName: 'DirectionalLight' | 'SpotLight',
  direction: ArrayLike<number> | undefined,
): SpawnLightInvalidBoundsError | null {
  if (
    direction === undefined ||
    ((direction[0] ?? 0) === 0 && (direction[1] ?? 0) === 0 && (direction[2] ?? 0) === 0)
  ) {
    return new SpawnLightInvalidBoundsError(
      componentName,
      'direction',
      direction === undefined
        ? [0, 0, 0]
        : [direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0],
    );
  }
  return null;
}
const shadowLowerBound = (
  field: string,
  value: number,
  bound: number,
  operator: '>=' | '>',
  hint?: string,
) =>
  err(
    new ShadowInvalidConfigError(
      field,
      value,
      { kind: 'lower-bound', value: bound, operator },
      hint,
    ),
  );
const shadowRange = (field: string, value: number, min: number, max: number, hint?: string) =>
  err(new ShadowInvalidConfigError(field, value, { kind: 'range', min, max }, hint));
const shadowAllowed = (field: string, value: number, values: readonly number[], hint?: string) =>
  err(new ShadowInvalidConfigError(field, value, { kind: 'allowed-values', values }, hint));
const lightBounds = (
  component: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[0],
  field: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[1],
  value: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[2],
) => err(new SpawnLightInvalidBoundsError(component, field, value));
const numField = (data: Readonly<Record<string, unknown>>, key: string, fallback: number): number =>
  (data[key] as number | undefined) ?? fallback;
const F32_MAX = (2 - 2 ** -23) * 2 ** 127;
function isNonsingularMat4(matrix: ArrayLike<number>): boolean {
  const rows = Float64Array.from(
    { length: 16 },
    (_, i) => matrix[(i % 4) * 4 + Math.floor(i / 4)] as number,
  );
  for (let col = 0; col < 4; col++) {
    const target = col * 4;
    let pivot = target;
    for (let row = col + 1; row < 4; row++) {
      if (Math.abs(rows[row * 4 + col] as number) > Math.abs(rows[pivot + col] as number))
        pivot = row * 4;
    }
    if (rows[pivot + col] === 0) return false;
    for (let lane = col; lane < 4; lane++)
      [rows[pivot + lane], rows[target + lane]] = [
        rows[target + lane] as number,
        rows[pivot + lane] as number,
      ];
    for (let row = col + 1; row < 4; row++) {
      const offset = row * 4;
      const factor = (rows[offset + col] as number) / (rows[target + col] as number);
      for (let lane = col + 1; lane < 4; lane++)
        rows[offset + lane] =
          (rows[offset + lane] as number) - factor * (rows[target + lane] as number);
    }
  }
  return true;
}
const isFiniteF32Vec = (
  values: ArrayLike<number> | undefined,
  len: number,
): values is ArrayLike<number> =>
  values?.length === len && Array.from(values).every((v) => Number.isFinite(Math.fround(v)));
function validateExplicitShadowProjection(
  data: Readonly<Record<string, unknown>>,
  kind: 'directional' | 'point' | 'spot',
): LightValidationResult {
  if (data.shadowProjection !== 1) return ok(undefined);
  if (kind === 'point')
    return isFiniteF32Vec(data.shadowPosition as ArrayLike<number> | undefined, 3)
      ? ok(undefined)
      : shadowRange('shadowPosition', 0, -F32_MAX, F32_MAX, 'three finite world-space coordinates');
  const matrix = data.shadowViewProjection as ArrayLike<number> | undefined;
  if (!isFiniteF32Vec(matrix, 16))
    return shadowLowerBound(
      'shadowViewProjection',
      0,
      0,
      '>',
      'a finite nonsingular reverse-Z world-to-clip matrix',
    );
  const badOrtho =
    kind === 'directional' && ([3, 7, 11].some((i) => matrix[i] !== 0) || matrix[15] !== 1);
  if (!isNonsingularMat4(matrix) || badOrtho)
    return shadowLowerBound(
      'shadowViewProjection',
      0,
      0,
      '>',
      kind === 'directional'
        ? 'a nonsingular orthographic reverse-Z matrix'
        : 'a nonsingular reverse-Z matrix',
    );
  return ok(undefined);
}
function validateShadowPolicy(
  data: Readonly<Record<string, unknown>>,
  kind: 'directional' | 'point' | 'spot',
): LightValidationResult {
  const modeFields =
    kind === 'directional'
      ? (['shadowBiasMode'] as const)
      : (['shadowProjection', 'shadowBiasMode'] as const);
  for (const field of modeFields) {
    const value = numField(data, field, 0);
    if (value !== 0 && value !== 1) return shadowAllowed(field, value, [0, 1]);
  }
  const rangeFields =
    kind === 'directional'
      ? ([['shadowIntensity', 1, 0, 1]] as const)
      : ([
          ['shadowRadius', 1, 0, F32_MAX],
          ['shadowIntensity', 1, 0, 1],
          ['shadowMapAspect', 1, Number.MIN_VALUE, F32_MAX],
          ['shadowRevision', 0, 0, Number.MAX_SAFE_INTEGER],
        ] as const);
  for (const [field, fallback, min, max] of rangeFields) {
    const value = numField(data, field, fallback);
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (field === 'shadowRevision' && !Number.isSafeInteger(value))
    )
      return shadowRange(field, value, min, max);
  }
  if (kind !== 'directional') {
    const values = kind === 'point' ? [1, 6] : [1, 6, 7];
    const filter = numField(data, 'shadowFilter', 6);
    if (!values.includes(filter)) return shadowAllowed('shadowFilter', filter, values);
    return validateExplicitShadowProjection(data, kind);
  }
  return ok(undefined);
}
function validateDirectionalPcssParams(
  data: Readonly<Record<string, unknown>>,
  shadowFilter: number,
): LightValidationResult {
  if (
    shadowFilter !== DirectionalShadowFilterValue.pcssMedium &&
    shadowFilter !== DirectionalShadowFilterValue.pcssHigh
  ) {
    return ok(undefined);
  }
  const sourceAngle = numField(data, 'sourceAngle', 0.5357);
  const maxDegrees = (2 * PCSS_RADIUS_MAX * 180) / Math.PI;
  if (!Number.isFinite(sourceAngle) || sourceAngle < 0 || sourceAngle > Math.fround(maxDegrees)) {
    return shadowRange('sourceAngle', sourceAngle, 0, maxDegrees);
  }
  const pen = numField(data, 'maxPenumbraTexels', 32);
  if (!Number.isInteger(pen) || pen < PCSS_PENUMBRA_MIN || pen > PCSS_PENUMBRA_MAX)
    return shadowRange(
      'maxPenumbraTexels',
      pen,
      PCSS_PENUMBRA_MIN,
      PCSS_PENUMBRA_MAX,
      'a finite integer in [1, 64]',
    );
  return ok(undefined);
}
export function validateDirectionalLightData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const dirErr = validateDirection(
    'DirectionalLight',
    data.direction as ArrayLike<number> | undefined,
  );
  if (dirErr !== null) return err(dirErr);
  const csl = numField(data, 'contactShadowLength', 0);
  if (!Number.isFinite(csl) || csl < 0)
    return shadowLowerBound(
      'contactShadowLength',
      csl,
      0,
      '>=',
      'a finite value >= 0 (0 disables contact shadows)',
    );
  const sourceAngle = numField(data, 'sourceAngle', 0.5357);
  if (!Number.isFinite(sourceAngle) || sourceAngle < 0)
    return shadowLowerBound(
      'sourceAngle',
      sourceAngle,
      0,
      '>=',
      'a finite angle in degrees >= 0 (0 is a point light)',
    );
  if (data.castShadow !== true) return ok(undefined);
  const mapSize = numField(data, 'mapSize', 2048);
  if (!Number.isInteger(mapSize) || mapSize < 1)
    return shadowLowerBound('mapSize', mapSize, 1, '>=');
  const policy = validateShadowPolicy(data, 'directional');
  if (!policy.ok) return policy;
  for (const [field, fallback, min, max, integer] of [
    ['cascadeCount', 4, 1, 4, true],
    ['splitLambda', 0.5, 0, 1, false],
    ['cascadeBlend', 0.2, 0, 0.5, false],
  ] as const) {
    const value = numField(data, field, fallback);
    if (value < min || value > max || (integer && !Number.isInteger(value)))
      return shadowRange(field, value, min, max);
  }
  const shadowDistance = numField(data, 'shadowDistance', 100);
  if (shadowDistance <= 0) return shadowLowerBound('shadowDistance', shadowDistance, 0, '>');
  const shadowFilter = numField(data, 'shadowFilter', 6);
  const allowedFilters = Object.values(DirectionalShadowFilterChoice);
  if (!Number.isFinite(shadowFilter) || !allowedFilters.includes(shadowFilter as never))
    return shadowAllowed(
      'shadowFilter',
      shadowFilter,
      allowedFilters,
      `one of [${Object.keys(DirectionalShadowFilterChoice).join(', ')}]`,
    );
  return validateDirectionalPcssParams(data, shadowFilter);
}
export function validateRectAreaLightData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const intensity = numField(data, 'intensity', 1);
  if (typeof intensity !== 'number' || !Number.isFinite(intensity) || intensity < 0)
    return lightBounds('RectAreaLight', 'intensity', intensity);
  const color = (data.color as ArrayLike<number> | undefined) ?? [1, 1, 1];
  if (
    color.length !== 3 ||
    Array.from(color).some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)
  )
    return lightBounds('RectAreaLight', 'color', Array.from(color));
  for (const [field, def] of [
    ['width', 1],
    ['height', 1],
    ['range', Number.POSITIVE_INFINITY],
  ] as const) {
    const value = numField(data, field, def);
    if (
      typeof value !== 'number' ||
      Number.isNaN(value) ||
      value <= 0 ||
      (field !== 'range' && !Number.isFinite(value))
    )
      return lightBounds('RectAreaLight', field, value);
  }
  return ok(undefined);
}
export type RectAreaWorldFrame = Readonly<
  Record<'center' | 'axisX' | 'axisY' | 'normal', Float32Array>
> &
  Readonly<Record<'halfWidth' | 'halfHeight', number>>;
function norm3(x: number, y: number, z: number): Float32Array {
  const out = new Float32Array(3);
  const len = Math.hypot(x, y, z);
  if (len > 0) {
    out[0] = x / len;
    out[1] = y / len;
    out[2] = z / len;
  }
  return out;
}
export function buildRectAreaWorldFrame(
  input: Readonly<Record<'center' | 'axisX' | 'axisY', ArrayLike<number>>> &
    Readonly<Record<'width' | 'height', number>>,
): RectAreaWorldFrame {
  const center = new Float32Array([
    input.center[0] ?? 0,
    input.center[1] ?? 0,
    input.center[2] ?? 0,
  ]);
  const axisX = norm3(input.axisX[0] ?? 0, input.axisX[1] ?? 0, input.axisX[2] ?? 0);
  const axisY = norm3(input.axisY[0] ?? 0, input.axisY[1] ?? 0, input.axisY[2] ?? 0);
  const [ax, ay, az] = [axisX[0] as number, axisX[1] as number, axisX[2] as number];
  const [bx, by, bz] = [axisY[0] as number, axisY[1] as number, axisY[2] as number];
  const normal = norm3(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
  for (let i = 0; i < 3; i++) normal[i] = normal[i] === 0 ? 0 : (normal[i] ?? 0);
  return {
    center,
    axisX,
    axisY,
    normal,
    halfWidth: Math.max(0, input.width * 0.5),
    halfHeight: Math.max(0, input.height * 0.5),
  };
}
export const rectAreaFacesPoint = (f: RectAreaWorldFrame, p: ArrayLike<number>): boolean =>
  (f.normal[0] ?? 0) * ((p[0] ?? 0) - (f.center[0] ?? 0)) +
    (f.normal[1] ?? 0) * ((p[1] ?? 0) - (f.center[1] ?? 0)) +
    (f.normal[2] ?? 0) * ((p[2] ?? 0) - (f.center[2] ?? 0)) >
  0;

// === Camera projection & cubemap views ===
export type AsymmetricFovTangents = Readonly<
  Record<'tanLeft' | 'tanRight' | 'tanUp' | 'tanDown', number>
>;
export function asymmetricPerspectiveReverseZ<TMat extends Float32Array>(
  out: TMat,
  fov: AsymmetricFovTangents,
  near: number,
  far: number,
): TMat {
  const { tanLeft, tanRight, tanUp, tanDown } = fov;
  if (
    !Number.isFinite(tanLeft) ||
    !Number.isFinite(tanRight) ||
    !(tanRight > tanLeft) ||
    !Number.isFinite(tanUp) ||
    !Number.isFinite(tanDown) ||
    !(tanUp > tanDown)
  ) {
    throw new CameraError(
      'camera-projection-invalid',
      'asymmetricFov',
      `${tanLeft},${tanRight},${tanDown},${tanUp}`,
      'finite tangents with tanRight > tanLeft and tanUp > tanDown',
      'supply valid OpenXR frustum tangents (tan(angleLeft/Right/Down/Up))',
    );
  }
  if (!Number.isFinite(near) || !(near > 0) || !(far > near)) {
    throw new CameraError(
      'camera-projection-invalid',
      'near/far',
      `${near}/${far}`,
      'finite near > 0 and far > near (or +Infinity)',
      'set Camera.near > 0 and Camera.far > Camera.near',
    );
  }
  const [w, h, inf] = [tanRight - tanLeft, tanUp - tanDown, !Number.isFinite(far) && far > 0];
  out.fill(0);
  out[0] = 2 / w;
  out[5] = 2 / h;
  out[8] = (tanRight + tanLeft) / w;
  out[9] = (tanUp + tanDown) / h;
  out[10] = inf ? 0 : near / (far - near);
  out[11] = -1;
  out[14] = inf ? near : (near * far) / (far - near);
  return out;
}
function perspectiveReverseZ<TMat extends Float32Array>(
  out: TMat,
  fovy: number,
  aspect: number,
  near: number,
  far: number,
): TMat {
  const f = 1 / Math.tan(fovy * 0.5);
  const inf = !Number.isFinite(far) && far > 0;
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = inf ? 0 : near / (far - near);
  out[11] = -1;
  out[14] = inf ? near : (near * far) / (far - near);
  return out;
}
function orthographicReverseZ<TMat extends Float32Array>(
  out: TMat,
  left: number,
  right: number,
  top: number,
  bottom: number,
  near: number,
  far: number,
): TMat {
  const [lr, bt, nf] = [1 / (left - right), 1 / (bottom - top), 1 / (far - near)];
  out.fill(0);
  out[0] = -2 * lr;
  out[5] = -2 * bt;
  out[10] = nf;
  out[12] = (left + right) * lr;
  out[13] = (top + bottom) * bt;
  out[14] = far * nf;
  out[15] = 1;
  return out;
}
export function cameraLensProjection<TMat extends Float32Array>(
  camera: {
    readonly projection: CameraProjection;
    readonly asymmetricFov?: AsymmetricFovTangents;
    readonly fov: number;
    readonly aspect: number;
    readonly near: number;
    readonly far: number;
    readonly infiniteFarPlane?: boolean;
    readonly orthoLeft: number;
    readonly orthoRight: number;
    readonly orthoTop: number;
    readonly orthoBottom: number;
    readonly projectionOffset?: readonly [number, number];
  },
  out: TMat,
): TMat {
  if (camera.projection === 'orthographic') {
    orthographicReverseZ(
      out,
      camera.orthoLeft,
      camera.orthoRight,
      camera.orthoTop,
      camera.orthoBottom,
      camera.near,
      camera.far,
    );
  } else if (camera.projection === 'asymmetric-fov') {
    const tangents = camera.asymmetricFov ?? {
      tanLeft: camera.orthoLeft,
      tanRight: camera.orthoRight,
      tanUp: camera.orthoTop,
      tanDown: camera.orthoBottom,
    };
    asymmetricPerspectiveReverseZ(
      out,
      tangents,
      camera.near,
      camera.infiniteFarPlane ? Infinity : camera.far,
    );
  } else {
    perspectiveReverseZ(
      out,
      validateCameraPerspectiveFov(camera.fov),
      camera.aspect,
      camera.near,
      camera.infiniteFarPlane ? Infinity : camera.far,
    );
  }
  const [x, y] = [camera.projectionOffset?.[0] ?? 0, camera.projectionOffset?.[1] ?? 0];
  for (let col = 0; col < 16; col += 4) {
    const w = out[col + 3] ?? 0;
    out[col] = (out[col] ?? 0) + x * w;
    out[col + 1] = (out[col + 1] ?? 0) + y * w;
  }
  return out;
}

export function materialUsesPlanarReflection(
  schema: readonly { readonly name: string; readonly type: string }[] | undefined,
): boolean {
  if (schema === undefined) return false;
  const admitted = getAdmittedParamSchemaInterface(schema as readonly ParamSchemaEntry[]);
  if (admitted !== undefined) return admitted.parameterTypes.get('planarReflection') === 'u32';
  return schema.some((e) => e.name === 'planarReflection' && e.type === 'u32');
}
export type CaptureFaceKind = 'planar' | 'probe' | 'cube';
export type RenderFeatureCapturePolicy =
  | 'display-only'
  | 'all'
  | { readonly faces: readonly CaptureFaceKind[] };
export type CubeCameraFaceView<
  TMat extends Float32Array = Float32Array,
  TVec extends ArrayLike<number> = ArrayLike<number>,
> = Readonly<Record<'direction' | 'up', readonly [number, number, number]>> &
  Readonly<Record<'near' | 'far', number>> &
  Readonly<Record<'view' | 'projection' | 'viewProjection', TMat>> & {
    readonly face: CubeCameraFace;
    readonly position: TVec;
  };
export type CubeCameraFaceViewInput<TVec extends ArrayLike<number> = ArrayLike<number>> = Readonly<
  Record<'near' | 'far', number>
> & {
  readonly position: TVec;
};
const FACE_ORIENTATION: ReadonlyArray<{
  readonly direction: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}> = [
  { direction: [1, 0, 0], up: [0, 1, 0] },
  { direction: [-1, 0, 0], up: [0, 1, 0] },
  { direction: [0, 1, 0], up: [0, 0, -1] },
  { direction: [0, -1, 0], up: [0, 0, 1] },
  { direction: [0, 0, 1], up: [0, 1, 0] },
  { direction: [0, 0, -1], up: [0, 1, 0] },
];
function lookAtMat4(
  out: Float32Array,
  eye: ArrayLike<number>,
  center: ArrayLike<number>,
  up: ArrayLike<number>,
): Float32Array {
  const [ex, ey, ez] = [eye[0] ?? 0, eye[1] ?? 0, eye[2] ?? 0];
  let [zx, zy, zz] = [ex - (center[0] ?? 0), ey - (center[1] ?? 0), ez - (center[2] ?? 0)];
  let len = Math.hypot(zx, zy, zz);
  if (len === 0) {
    out.fill(0);
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
    return out;
  }
  zx /= len;
  zy /= len;
  zz /= len;
  const [ux, uy, uz] = [up[0] ?? 0, up[1] ?? 0, up[2] ?? 0];
  let [xx, xy, xz] = [uy * zz - uz * zy, uz * zx - ux * zz, ux * zy - uy * zx];
  len = Math.hypot(xx, xy, xz);
  if (len > 0) {
    xx /= len;
    xy /= len;
    xz /= len;
  }
  const [yx, yy, yz] = [zy * xz - zz * xy, zz * xx - zx * xz, zx * xy - zy * xx];
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
  return out;
}
function mulMat4(out: Float32Array, a: Float32Array, b: Float32Array): Float32Array {
  for (let col = 0; col < 4; col++) {
    const [b0, b1, b2, b3] = [
      b[col * 4] as number,
      b[col * 4 + 1] as number,
      b[col * 4 + 2] as number,
      b[col * 4 + 3] as number,
    ];
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        (a[row] as number) * b0 +
        (a[4 + row] as number) * b1 +
        (a[8 + row] as number) * b2 +
        (a[12 + row] as number) * b3;
    }
  }
  return out;
}
export function buildCubeCameraFaceViews<
  TMat extends Float32Array = Float32Array,
  TVec extends ArrayLike<number> = ArrayLike<number>,
>(input: CubeCameraFaceViewInput<TVec>): CubeCameraFaceView<TMat, TVec>[] {
  if (
    !Number.isFinite(input.near) ||
    input.near <= 0 ||
    !Number.isFinite(input.far) ||
    input.far <= input.near
  ) {
    throw new RangeError('CubeCamera requires finite near > 0 and far > near.');
  }
  const projTpl = perspectiveReverseZ(new Float32Array(16), Math.PI / 2, 1, input.near, input.far);
  const views: CubeCameraFaceView<TMat, TVec>[] = [];
  const target = [0, 0, 0];
  for (const [index, face] of CUBE_CAMERA_FACE_ORDER.entries()) {
    const o = FACE_ORIENTATION[index];
    if (!o) continue;
    for (let a = 0; a < 3; a++) target[a] = (input.position[a] ?? 0) + (o.direction[a] as number);
    const view = lookAtMat4(new Float32Array(16), input.position, target, o.up) as TMat;
    const projection = (index === 0 ? projTpl : new Float32Array(projTpl)) as TMat;
    const viewProjection = mulMat4(new Float32Array(16), projection, view) as TMat;
    views.push({
      position: input.position,
      face,
      direction: o.direction,
      up: o.up,
      near: input.near,
      far: input.far,
      view,
      projection,
      viewProjection,
    });
  }
  return views;
}

// === Volumetric fog contract ===
export const MAX_VOLUMETRIC_FOG_OWNERS = 11;
export const VolumetricFogSamplingValue = {
  noise: 0,
  density: 1,
  densityAlbedo: 2,
  uniform: 3,
} as const;
export type VolumetricFogSampling = 'noise' | 'density' | 'density-albedo' | 'uniform';
export type VolumeDensityBinding = Readonly<Record<'guid' | 'format', string>> & {
  readonly shape: {
    readonly viewDimension: '2d' | '2d-array' | '3d';
    readonly extent: Readonly<Record<'width' | 'height', number>> & {
      readonly [K in 'depth' | 'layers']?: number;
    };
  };
  readonly generation: number;
  readonly colorSpace?: 'linear' | 'srgb';
};
export type VolumeBounds = Readonly<Record<'min' | 'max', readonly [number, number, number]>>;
export type VolumetricFogAuthoring<TEntity = number> = Readonly<
  Record<'extinction' | 'albedo' | 'emission', readonly [number, number, number]>
> &
  Readonly<Record<'anisotropy' | 'maxDistance', number>> & {
    readonly bounds: VolumeBounds;
    readonly light: TEntity;
    readonly spotLight?: TEntity;
    readonly density?: VolumeDensityBinding;
    readonly sampling?: VolumetricFogSampling;
  };
export type ValidatedVolumetricFog<TEntity = number> = VolumetricFogAuthoring<TEntity>;
const VALID_FOG_SAMPLINGS = new Set(['noise', 'density', 'density-albedo', 'uniform']);
function checkFogDensityBinding<TEntity>(
  input: VolumetricFogAuthoring<TEntity>,
): VolumeError | undefined {
  if (input.sampling === 'uniform') return undefined;
  const d = input.density;
  if (d === undefined) return new VolumeDensityShapeMismatchError('', 'none');
  if (d.shape.viewDimension !== '3d' || d.colorSpace === 'srgb')
    return new VolumeDensityShapeMismatchError(d.guid, d.shape.viewDimension);
  if (
    input.sampling === 'density-albedo' &&
    d.format !== 'rgba8unorm' &&
    d.format !== 'rgba16float'
  )
    return new VolumeInvalidParametersError(input, { field: 'density.format', value: d.format });
  return undefined;
}
export function validateVolumetricFog<TEntity = number>(
  input: VolumetricFogAuthoring<TEntity>,
): Result<ValidatedVolumetricFog<TEntity>, VolumeError> {
  const validRange = (
    v: readonly [number, number, number],
    min: number,
    max = Number.POSITIVE_INFINITY,
  ) => v.every((e) => Number.isFinite(e) && e >= min && e <= max);
  const densityErr = checkFogDensityBinding(input);
  if (densityErr instanceof VolumeDensityShapeMismatchError) return err(densityErr);
  if (
    !input.bounds.min.every(Number.isFinite) ||
    !input.bounds.max.every(Number.isFinite) ||
    !input.bounds.max.every((v, i) => v > (input.bounds.min[i] ?? v))
  ) {
    return err(new VolumeInvalidBoundsError(input.bounds));
  }
  if (densityErr !== undefined) return err(densityErr);
  if (
    !validRange(input.extinction, 0) ||
    !validRange(input.albedo, 0, 1) ||
    !validRange(input.emission, 0) ||
    !Number.isFinite(input.anisotropy) ||
    input.anisotropy <= -1 ||
    input.anisotropy >= 1 ||
    !Number.isFinite(input.maxDistance) ||
    input.maxDistance <= 0 ||
    (input.sampling !== undefined && !VALID_FOG_SAMPLINGS.has(input.sampling))
  ) {
    return err(new VolumeInvalidParametersError(input));
  }
  return ok(input);
}
export type VolumetricFogLightKind = 'directional' | 'point' | 'spot';
export type VolumeProjectorTuple = Readonly<
  Record<'guid' | 'view' | 'sampler' | 'projection', string>
> &
  Readonly<Record<'generation' | 'revision', number>>;
export type VolumeSelectedLightFacts = Readonly<
  Record<'entity' | 'revision' | 'shadowTile', number>
> & {
  readonly kind: VolumetricFogLightKind;
  readonly pointLightEntity?: number;
  readonly spotLightEntity?: number;
  readonly projector?: VolumeProjectorTuple;
};
export type VolumeRecoveryState = Readonly<Record<'generation' | 'deviceEpoch', number>> & {
  readonly [K in 'candidateGeneration' | 'lkgGeneration']?: number;
} & { readonly [K in 'selectedLight']?: VolumeSelectedLightFacts } & {
  readonly candidateFailure?:
    | 'submit-failed'
    | 'stale-generation'
    | 'missing-selected-light'
    | 'missing-shadow';
  readonly guid: string;
  readonly status: 'accepted' | 'candidate' | 'degraded' | 'recovering';
  readonly candidateDigest?: string;
  readonly candidateSelectedLight?: VolumeSelectedLightFacts;
};
export type VolumetricFogResourceFacts = Readonly<
  Record<
    | 'generation'
    | 'liveResourceCount'
    | 'currentBytes'
    | 'historyBytes'
    | 'scratchBytes'
    | 'bufferBytes'
    | 'totalBytes'
    | 'physicalResourceCount'
    | 'sampleCount'
    | 'resolvedPixelCount',
    number
  >
>;
export type VolumetricFogInspectionStatus = 'off' | 'available' | 'unavailable' | 'degraded';
export type VolumetricFogResourceStage = 'none' | 'candidate' | 'accepted' | 'lkg' | 'recovering';
export type VolumetricFogInspection = Readonly<
  Record<'ownerCount' | 'deviceEpoch' | 'passCount' | 'sampleCount' | 'memoryBytes', number>
> &
  Readonly<Record<'guid' | 'digest' | 'candidateDigest', string | undefined>> &
  Readonly<Record<'generation' | 'candidateGeneration' | 'lkgGeneration', number | undefined>> &
  Readonly<
    Record<'selectedLight' | 'candidateSelectedLight', VolumeSelectedLightFacts | undefined>
  > & {
    readonly resourceFacts: VolumetricFogResourceFacts | undefined;
    readonly format: TextureFormat | undefined;
    readonly candidateFailure: VolumeRecoveryState['candidateFailure'];
    readonly resourceStage: VolumetricFogResourceStage;
    readonly status: VolumetricFogInspectionStatus;
  };
export type VolumetricFogInspectionInput = {
  readonly [K in 'passCount' | 'sampleCount' | 'memoryBytes']?: number;
} & {
  readonly authored: boolean;
  readonly capability: 'available' | 'unavailable';
  readonly degraded?: boolean;
  readonly recovery?: VolumeRecoveryState;
  readonly acceptedDigest?: string;
  readonly format?: TextureFormat;
  readonly resourceFacts?: VolumetricFogResourceFacts;
};
export function inspectVolumetricFog(input: VolumetricFogInspectionInput): VolumetricFogInspection {
  const rec = input.recovery;
  const resourceStage: VolumetricFogResourceStage =
    !input.authored || rec === undefined
      ? 'none'
      : rec.status === 'candidate'
        ? 'candidate'
        : rec.status === 'recovering'
          ? 'recovering'
          : rec.status === 'degraded'
            ? 'lkg'
            : 'accepted';
  const status: VolumetricFogInspectionStatus = !input.authored
    ? 'off'
    : input.capability === 'unavailable'
      ? 'unavailable'
      : input.degraded === true || rec?.status === 'degraded'
        ? 'degraded'
        : 'available';
  return Object.freeze({
    ownerCount: 0,
    status,
    resourceStage,
    guid: rec?.guid,
    generation: rec?.generation,
    digest: input.acceptedDigest,
    candidateGeneration: rec?.candidateGeneration,
    candidateDigest: rec?.candidateDigest,
    lkgGeneration: rec?.lkgGeneration,
    candidateFailure: rec?.candidateFailure,
    deviceEpoch: rec?.deviceEpoch ?? 0,
    format: input.format,
    passCount: input.passCount ?? 0,
    sampleCount: input.sampleCount ?? 0,
    memoryBytes: input.memoryBytes ?? 0,
    resourceFacts: input.resourceFacts,
    selectedLight: rec?.selectedLight,
    candidateSelectedLight: rec?.candidateSelectedLight,
  });
}
export type VolumetricFogExtract<TEntity = number> =
  | { readonly status: 'off' }
  | {
      readonly status: 'available';
      readonly fogs: readonly ValidatedVolumetricFog<TEntity>[];
      readonly kept: readonly number[];
      readonly budget?: VolumeOwnerBudgetExceededError;
    };
export function volumetricFogImportance(bounds: VolumeBounds, eye: ArrayLike<number>): number {
  let [r2, d2] = [0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const [min, max, pos] = [
      bounds.min[axis] as number,
      bounds.max[axis] as number,
      eye[axis] as number,
    ];
    const half = (max - min) / 2;
    r2 += half * half;
    const out = pos < min ? min - pos : pos > max ? pos - max : 0;
    d2 += out * out;
  }
  return r2 / (d2 + r2 || 1);
}
export function extractVolumetricFog<TEntity = number>(
  inputs: readonly VolumetricFogAuthoring<TEntity>[],
  eye?: ArrayLike<number>,
): Result<VolumetricFogExtract<TEntity>, VolumeError> {
  if (inputs.length === 0) return ok({ status: 'off' });
  const validated: ValidatedVolumetricFog<TEntity>[] = [];
  for (const input of inputs) {
    const checked = validateVolumetricFog(input);
    if (!checked.ok) return checked;
    validated.push(checked.value);
  }
  if (inputs.length <= MAX_VOLUMETRIC_FOG_OWNERS)
    return ok({ status: 'available', fogs: validated, kept: validated.map((_, i) => i) });
  const order = inputs.map((_, i) => i);
  if (eye !== undefined) {
    const score = inputs.map((inp) => volumetricFogImportance(inp.bounds, eye));
    order.sort((a, b) => (score[b] as number) - (score[a] as number) || a - b);
  }
  const kept = order.slice(0, MAX_VOLUMETRIC_FOG_OWNERS).sort((a, b) => a - b);
  const keptSet = new Set(kept);
  const dropped = inputs.map((_, i) => i).filter((i) => !keptSet.has(i));
  return ok({
    status: 'available',
    fogs: kept.map((i) => validated[i] as ValidatedVolumetricFog<TEntity>),
    kept,
    budget: new VolumeOwnerBudgetExceededError(inputs.length, MAX_VOLUMETRIC_FOG_OWNERS, dropped),
  });
}

// === Dynamic geometry budget & contracts ===
export const DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES = 64 * 1024 * 1024;
export function validateDynamicGeometryMeshBudget(maxMeshBytes: number): void {
  const maxMeshByteLimit = 512 * 1024 * 1024;
  if (!Number.isSafeInteger(maxMeshBytes) || maxMeshBytes < 1 || maxMeshBytes > maxMeshByteLimit) {
    throw new RangeError(
      `maxMeshBytes must be a positive safe integer no greater than ${maxMeshByteLimit}`,
    );
  }
}
export type DynamicGeometryPrepareInput<TWorld = unknown> = {
  readonly [K in 'entity' | 'physicsEntity' | 'topologyRevision']?: number;
} & {
  readonly world: TWorld;
  readonly fixedStep?: number;
  readonly meshHandle: AssetHandle<'mesh'>;
  readonly revision: number;
  readonly materialIdentity?: string;
  readonly renderAttributes?: 'full' | 'packed-rows';
};
export type DynamicGeometryContentInput = Omit<
  DynamicGeometryPrepareInput<object>,
  'meshHandle' | 'world'
> & {
  readonly world: object;
  readonly mesh: MeshAsset;
  readonly meshHandle?: AssetHandle<'mesh'>;
  readonly admittedMesh?: true;
};
export type DynamicGeometryOrdering = { readonly world: object; readonly fixedStep: number };
export type DynamicGeometryCandidateState =
  | 'prepared'
  | 'accepted'
  | 'published'
  | 'cancelled'
  | 'retired';
export type DynamicGeometryCandidate = Readonly<
  Record<'generation' | 'meshBytes' | 'revision' | 'topologyRevision', number>
> &
  Readonly<Record<'owner' | 'world', object>> & {
    readonly [K in 'entity' | 'physicsEntity' | 'fixedStep']?: number;
  } & {
    readonly candidateId: string;
    readonly gpuReady: boolean;
    readonly state: DynamicGeometryCandidateState;
    readonly materialIdentity?: string;
    readonly meshHandle?: AssetHandle<'mesh'>;
  };
export type DynamicGeometryRecordStageLane = 'cpu' | 'gpu' | 'mixed';
export type DynamicGeometryReceipt = Readonly<
  Record<'generation' | 'revision' | 'topologyRevision' | 'frameId' | 'deviceGeneration', number>
> & {
  readonly candidateId: string;
  readonly fixedStep?: number;
  readonly recordStageConsumed: boolean;
  readonly recordStageLane?: DynamicGeometryRecordStageLane;
  readonly publicationFixedStep?: number;
  readonly frame: Readonly<Record<'frameId' | 'deviceGeneration', number>> & {
    readonly completed?: Promise<unknown>;
  };
};
export type PreparedMeshResidency = {
  isCurrent(): boolean;
  commit(entity: number): boolean;
  cancel(): void;
};
export type MeshResidencyErrorCode =
  | 'mesh-residency-world-not-attached'
  | 'mesh-residency-invalid-handle'
  | 'mesh-residency-budget-exceeded'
  | 'mesh-residency-gpu-failed'
  | 'mesh-residency-gpu-not-ready';
export class MeshResidencyError extends Error {
  constructor(
    readonly code: MeshResidencyErrorCode,
    readonly expected: string,
    readonly hint: string,
    readonly actual?: unknown,
  ) {
    super(`${code}: ${expected}`);
    this.name = 'MeshResidencyError';
  }
}
export type DynamicGeometryInspection = Readonly<
  Record<
    | 'generation'
    | 'prepared'
    | 'accepted'
    | 'published'
    | 'retired'
    | 'historyInvalidations'
    | 'invalidated'
    | 'meshBytes'
    | 'maxMeshBytes',
    number
  >
> & { readonly latestRevision?: number; readonly latestFrameId?: number };
export type DynamicGeometryLifecycleOptions = { readonly maxRetainedCandidates?: number };
export type DynamicGeometryErrorCode =
  | 'dynamic-geometry-disposed'
  | 'dynamic-geometry-world-not-attached'
  | 'dynamic-geometry-invalid'
  | 'dynamic-geometry-gpu-failed'
  | 'dynamic-geometry-gpu-not-ready'
  | 'dynamic-geometry-budget-exceeded'
  | 'dynamic-geometry-stale'
  | 'dynamic-geometry-generation-mismatch'
  | 'dynamic-geometry-candidate-not-found'
  | 'dynamic-geometry-candidate-state'
  | 'dynamic-geometry-receipt-mismatch'
  | 'dynamic-geometry-ordering-required';
export type DynamicGeometryErrorDetail = {
  readonly [K in 'revision' | 'generation' | 'requested' | 'used' | 'limit']?: number;
} & {
  readonly reason?: 'batch-count' | 'retained-count' | 'mesh-bytes';
  readonly code: DynamicGeometryErrorCode;
  readonly candidateId?: string;
  readonly pendingFenceCandidates?: number;
  readonly actual?: unknown;
};
export class DynamicGeometryError extends Error {
  readonly detail: DynamicGeometryErrorDetail;
  constructor(
    readonly code: DynamicGeometryErrorCode,
    readonly expected: string,
    readonly hint: string,
    detail: Omit<DynamicGeometryErrorDetail, 'code'> = {},
  ) {
    super(`${code}: ${expected}`);
    this.name = 'DynamicGeometryError';
    this.detail = Object.freeze({ code, ...detail });
  }
}
export const dynamicGeometryFailure = (
  code: DynamicGeometryErrorCode,
  expected: string,
  hint: string,
  detail?: Omit<DynamicGeometryErrorDetail, 'code'>,
): Result<never, DynamicGeometryError> =>
  err(new DynamicGeometryError(code, expected, hint, detail));
export const cancelledDynamicGeometryPreparation = () =>
  dynamicGeometryFailure(
    'dynamic-geometry-candidate-state',
    'dynamic-geometry-candidate-state',
    'dynamic-geometry-candidate-state',
  );
const CRED_KEYS =
  'candidateId,owner,world,generation,entity,physicsEntity,gpuReady,meshBytes,revision,topologyRevision,materialIdentity,meshHandle,fixedStep'.split(
    ',',
  ) as readonly (keyof DynamicGeometryCandidate)[];
export const sameCandidateCredential = (
  a: DynamicGeometryCandidate,
  b: DynamicGeometryCandidate,
): boolean => CRED_KEYS.every((k) => a[k] === b[k]);

export type { Antialias };

import { isLightFunctionAtlasFormat, type LightFunctionAtlasFormat } from '@forgeax/engine-types';

export const LIGHT_FUNCTION_UV_MODE_VALUE = Object.freeze({
  repeat: 0,
  clamp: 1,
} as const);
export const LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN = 32;
export const LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION = 32768;
export const LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTIONS = [32, 64, 128, 256, 512, 1024] as const;
export type LightFunctionAtlasSlotResolution = number;
export const LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MIN = 2;
export const LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MAX = 16;
export const LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE = 1000;
export const LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS = 0.5;
export type LightFunctionAtlasDebugPreviewLayout = Readonly<
  Record<'sizePx' | 'rightPx' | 'topPx' | 'gridOpacity', number>
>;
export const DEFAULT_LIGHT_FUNCTION_ATLAS_DEBUG_PREVIEW_LAYOUT: LightFunctionAtlasDebugPreviewLayout =
  Object.freeze({
    sizePx: 200,
    rightPx: 16,
    topPx: 16,
    gridOpacity: 0.45,
  });
export type LightFunctionAtlasSettingsData = Readonly<
  Record<'enabled' | 'debugPreview' | 'supersample' | 'deferredUsesAtlas', boolean>
> & {
  readonly format: LightFunctionAtlasFormat;
  readonly edgeSize: number;
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  readonly debugPreviewLayout: LightFunctionAtlasDebugPreviewLayout;
};
export const DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS: LightFunctionAtlasSettingsData = Object.freeze({
  enabled: true,
  format: 'rgba8unorm',
  edgeSize: 4,
  slotResolution: 256,
  supersample: true,
  deferredUsesAtlas: true,
  debugPreview: false,
  debugPreviewLayout: DEFAULT_LIGHT_FUNCTION_ATLAS_DEBUG_PREVIEW_LAYOUT,
});
export type LightFunctionAtlasSettingsPatch = {
  readonly [K in 'enabled' | 'debugPreview' | 'supersample' | 'deferredUsesAtlas']?: boolean;
} & {
  readonly format?: LightFunctionAtlasFormat;
  readonly edgeSize?: number;
  readonly slotResolution?: LightFunctionAtlasSlotResolution;
  readonly debugPreviewLayout?: Partial<LightFunctionAtlasDebugPreviewLayout>;
};
function clampLfFinite(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
export function normalizeLightFunctionAtlasSettings(
  input?: LightFunctionAtlasSettingsPatch,
  base: LightFunctionAtlasSettingsData = DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
): LightFunctionAtlasSettingsData {
  if (input === undefined) return base;
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : base.enabled;
  const format = isLightFunctionAtlasFormat(input.format) ? input.format : base.format;
  const edgeSize = Math.round(
    clampLfFinite(
      input.edgeSize,
      base.edgeSize,
      LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MIN,
      LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MAX,
    ),
  );
  const maxSlotRes = Math.floor(LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION / edgeSize);
  const slotResolution: LightFunctionAtlasSlotResolution = Math.round(
    clampLfFinite(
      input.slotResolution,
      base.slotResolution,
      LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN,
      maxSlotRes,
    ),
  );
  const supersample = typeof input.supersample === 'boolean' ? input.supersample : base.supersample;
  const deferredUsesAtlas =
    typeof input.deferredUsesAtlas === 'boolean' ? input.deferredUsesAtlas : base.deferredUsesAtlas;
  const debugPreview =
    typeof input.debugPreview === 'boolean' ? input.debugPreview : base.debugPreview;
  const [baseLayout, inLayout] = [base.debugPreviewLayout, input.debugPreviewLayout];
  const debugPreviewLayout: LightFunctionAtlasDebugPreviewLayout =
    inLayout === undefined
      ? baseLayout
      : Object.freeze({
          sizePx: Math.round(clampLfFinite(inLayout.sizePx, baseLayout.sizePx, 32, 1024)),
          rightPx: Math.round(clampLfFinite(inLayout.rightPx, baseLayout.rightPx, 0, 2048)),
          topPx: Math.round(clampLfFinite(inLayout.topPx, baseLayout.topPx, 0, 2048)),
          gridOpacity: clampLfFinite(inLayout.gridOpacity, baseLayout.gridOpacity, 0, 1),
        });
  return Object.freeze({
    enabled,
    format,
    edgeSize,
    slotResolution,
    supersample,
    deferredUsesAtlas,
    debugPreview,
    debugPreviewLayout,
  });
}
export interface LightFunctionAtlasSlotAssignment {
  readonly slotIndex: number;
  readonly gridX: number;
  readonly gridY: number;
  readonly materialHandle: number;
  readonly materialInstanceId: number;
  readonly materialGuid?: string | undefined;
  readonly lightCount: number;
  readonly primaryLightKind: 'point' | 'spot' | 'rect-area' | 'directional';
}
export interface LightFunctionAtlasStatsData {
  readonly activeLights: number;
  readonly uniqueSlots: number;
  readonly deduplicatedCount: number;
  readonly evictedCount: number;
  readonly screenSpaceCount: number;
  readonly degraded: boolean;
  readonly enabled: boolean;
  readonly supersample: boolean;
  readonly deferredUsesAtlas: boolean;
  readonly format: LightFunctionAtlasFormat;
  readonly edgeSize: number;
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  readonly atlasResolution: number;
  readonly atlasMemoryBytes: number;
  readonly maxSlots: number;
  readonly slotAssignments: readonly LightFunctionAtlasSlotAssignment[];
}
export const EMPTY_LIGHT_FUNCTION_ATLAS_STATS: LightFunctionAtlasStatsData = Object.freeze({
  activeLights: 0,
  uniqueSlots: 0,
  deduplicatedCount: 0,
  evictedCount: 0,
  screenSpaceCount: 0,
  degraded: false,
  enabled: true,
  supersample: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.supersample,
  deferredUsesAtlas: true,
  format: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.format,
  edgeSize: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize,
  slotResolution: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.slotResolution,
  atlasResolution:
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize *
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.slotResolution,
  atlasMemoryBytes: 0,
  maxSlots:
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize * DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize,
  slotAssignments: Object.freeze([]),
});

export type CameraBuilderCommonOpts<TPostEffects = unknown, TLut = unknown> = {
  [K in 'temperature' | 'tint' | 'colorLutStrength' | 'near' | 'far' | 'outputGamma']?: number;
} & {
  exposure?: CameraExposure;
  temporalUpscalerQuality?: -1 | 0 | 1 | 2 | 3;
  bloomGaussianTier?: -1 | 0 | 1 | 2 | 3;
  colorLut?: TLut;
  projectionOffset?: readonly [number, number];
  postProcessing?: boolean;
  postEffects?: TPostEffects;
};
export function buildCameraBasePod<
  TDefaults extends { projectionOffset: Float32Array; clearColor: Float32Array },
>(defaults: TDefaults, opts: CameraBuilderCommonOpts): TDefaults {
  const exposure = opts.exposure ?? { kind: 'manual', multiplier: 1 };
  const [temperature, tint, colorLutStrength] = [
    opts.temperature ?? DEFAULT_WHITE_TEMPERATURE,
    opts.tint ?? 0,
    opts.colorLutStrength ?? 1,
  ];
  validateCameraColorGrading(temperature, tint, colorLutStrength);
  const offsetSource = opts.projectionOffset ?? defaults.projectionOffset;
  assertCameraProjectionOffset(offsetSource);
  const expCols = cameraExposureColumns(exposure);
  cameraTemporalUpscalerPreset(opts.temporalUpscalerQuality);
  return {
    ...defaults,
    postEffects: [...((opts.postEffects as readonly unknown[] | undefined) ?? [])],
    clearColor: new Float32Array(defaults.clearColor),
    ...(opts.near === undefined ? {} : { near: opts.near }),
    ...(opts.far === undefined ? {} : { far: opts.far }),
    ...(opts.postProcessing === undefined ? {} : { postProcessing: opts.postProcessing }),
    projectionOffset: new Float32Array(offsetSource),
    ...expCols,
    temporalUpscalerQuality: opts.temporalUpscalerQuality ?? -1,
    bloomGaussianTier: opts.bloomGaussianTier ?? -1,
    outputGamma: opts.outputGamma ?? 0,
    rates: new Float32Array(expCols.rates),
    temperature,
    tint,
    colorLut: opts.colorLut ?? 0,
    colorLutStrength,
  } as unknown as TDefaults;
}

export const MESH_DRAW_PARAMETER_FLOATS = 4;
