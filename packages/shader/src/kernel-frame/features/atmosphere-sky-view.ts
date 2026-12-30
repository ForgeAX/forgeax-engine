import { extractProjectionNearFar } from '../depth-pyramid.js';
import {
  atmosphereLightLuminance,
  groundSolarTransmittance,
  resolveAtmosphereSunLightIndex,
  sunHalfAngleRadians,
} from '../ground-solar.js';
import type { KernelRenderFeatureStage } from '../kernel-interfaces.js';
import { kernelMat4Invert } from '../math.js';
import type {
  KernelStandardCloudShadow,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from '../types.js';

const VIEW_FOG_CUTOFF_FLOAT = 326;
const VIEW_PRE_EXPOSURE_FLOAT = 327;
const VIEW_FOG_DIRECTIONAL_COLOR_FLOAT = 328;

/** Canonical `View` UBO size matching `@forgeax/engine-shader` `common.wgsl` (1408 B). */
const VIEW_UNIFORM_FLOATS = 352;
export const TABLE_UNIFORM_FLOATS = VIEW_UNIFORM_FLOATS + 16 + 24;
export const VIEW_ATMOSPHERE_OFFSET = 292;
export const SKY_VIEW_HEIGHT = 104;

// The fast perspective table covers the entire sphere. Use the capture's world
// azimuth for generation AND lookup, without changing any camera ray or light.
export function usesWorldSkyAxis(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
): boolean {
  const camera = frame.camera;
  return (
    state.aerialPerspectiveQuality === 'fast' &&
    !isOrthoAtmosphereProjection(
      camera,
      camera.unjitteredViewProj ?? camera.viewProj,
      Math.abs(camera.proj?.[15] ?? 0) > 0.5 ? 1 : 0,
    )
  );
}

export interface AtmosphereSkyKernelFeatureOptions {
  readonly name?: string | undefined;
  /**
   * Stage override for LUTs and `atmosphere-background`.
   * When omitted, LUTs run in `'before-opaque'` and sky background +
   * aerial composition run in `'after-opaque'` (post-opaque & post-`dynamic-gi`).
   * Pass `'before-opaque'` explicitly to opt into legacy pre-opaque background drawing.
   */
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** Stage for post-opaque sky background & `atmosphere-opaque-composition` (default: `'after-opaque'`). */
  readonly aerialStage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsCompute?: boolean | undefined;
  /**
   * When `true`, `atmosphere-opaque-composition` also applies analytic height fog to opaque
   * pixels (`fogSky.y = 0`) instead of restricting fog to sky pixels (`fogSky.y = 1`).
   */
  readonly ownsOpaqueFog?: boolean | undefined;
  /** Direction pointing TOWARD the sun. Defaults to the primary directional light in `frame.lights`. */
  readonly sunDirection?: readonly [number, number, number] | undefined;
  /** Outer-space solar RGB color override. Defaults to the primary directional light's `color`. */
  readonly sunColor?: readonly [number, number, number] | undefined;
  /** Outer-space solar illuminance override. Defaults to the primary directional light's `intensity`. */
  readonly sunIntensity?: number | undefined;
  /** `USkyAtmosphereComponent:SkyLuminanceFactor` RGB scale (default `[1, 1, 1]`). */
  readonly skyLuminanceFactor?: readonly [number, number, number] | undefined;
  readonly turbidity?: number | undefined;
  readonly mieAnisotropy?: number | undefined;
  readonly groundColor?: readonly [number, number, number] | undefined;
  readonly exposureScale?: number | undefined;
  readonly sunAngularRadius?: number | undefined;
  readonly physical?: boolean | undefined;
  readonly planetRadius?: number | undefined;
  readonly atmosphereHeight?: number | undefined;
  readonly rayleighScattering?: readonly [number, number, number] | undefined;
  readonly rayleighScaleHeight?: number | undefined;
  readonly mieScattering?: number | undefined;
  readonly mieAbsorption?: number | undefined;
  readonly mieScaleHeight?: number | undefined;
  readonly absorption?: readonly [number, number, number] | undefined;
  readonly absorptionPeakHeight?: number | undefined;
  readonly absorptionHalfWidth?: number | undefined;
  readonly multipleScattering?: number | undefined;
  readonly aerialPerspectiveDistanceScale?: number | undefined;
  readonly aerialPerspectiveStartDepth?: number | undefined;
  readonly aerialPerspectiveQuality?: 'rgb' | 'fast' | undefined;
  /** Number of slices in the scalar volume. A change rebuilds only that view resource. */
  readonly fastAerialDepth?: 4 | 8 | 16 | undefined;
  readonly skyViewSampleCountMin?: number | undefined;
  readonly skyViewSampleCountMax?: number | undefined;
  readonly transmittanceSmallFormat?: boolean | undefined;
  readonly sampleCountMaxPerSlice?: number | undefined;
  readonly skyAtmosphereAffectsHeightFog?: boolean | undefined;
  readonly heightFogContribution?: number | undefined;
  readonly backgroundOnly?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export type AtmosphereSkyRuntimeParams = Partial<
  Omit<AtmosphereSkyKernelFeatureOptions, 'name' | 'stage' | 'hdrFormat' | 'enabled'>
>;

/** Pre-opaque atmosphere inputs handed to volumetric clouds when capturing into the SkyLight cubemap. */
export interface AtmosphereSkyCaptureSettings {
  readonly realTimeCapture: boolean;
  readonly timeSlice: boolean;
  readonly cloudResolutionDivider: number;
  readonly cubemapResolution?: number | undefined;
  readonly lowerHemisphereColor: readonly [number, number, number] | undefined;
  readonly position: readonly [number, number, number];
}

export const DEFAULT_CAPTURE: AtmosphereSkyCaptureSettings = {
  realTimeCapture: false,
  timeSlice: false,
  cloudResolutionDivider: 2,
  cubemapResolution: 128,
  lowerHemisphereColor: undefined,
  position: [0, 0, 0],
};

function findPrimaryDirectionalLight(
  frame: KernelStandardPipelineFrame,
): KernelStandardLightInput | undefined {
  return frame.lights?.[resolveAtmosphereSunLightIndex(frame.lights)];
}

export function resolveSunFromFrame(
  frame: KernelStandardPipelineFrame,
  explicitDir: readonly [number, number, number] | undefined,
  outDir: [number, number, number],
): KernelStandardLightInput | undefined {
  const primaryLight = findPrimaryDirectionalLight(frame);
  if (explicitDir !== undefined) {
    outDir[0] = explicitDir[0];
    outDir[1] = explicitDir[1];
    outDir[2] = explicitDir[2];
    return primaryLight;
  }
  if (primaryLight?.direction !== undefined) {
    outDir[0] = -primaryLight.direction[0];
    outDir[1] = -primaryLight.direction[1];
    outDir[2] = -primaryLight.direction[2];
    return primaryLight;
  }
  outDir[0] = 0.45;
  outDir[1] = 0.65;
  outDir[2] = 0.6;
  return primaryLight;
}

export interface AtmosphereMutableState {
  explicitSunDir: readonly [number, number, number] | undefined;
  explicitSunColor: readonly [number, number, number] | undefined;
  explicitSunIntensity: number | undefined;
  sunColor: readonly [number, number, number];
  sunIntensity: number;
  skyLuminanceFactor: readonly [number, number, number];
  turbidity: number;
  mieAnisotropy: number;
  groundColor: readonly [number, number, number];
  exposureScale: number;
  sunAngularRadius: number | undefined;
  physical: boolean;
  planetRadius: number;
  atmosphereHeight: number;
  rayleighScattering: readonly [number, number, number];
  rayleighScaleHeight: number;
  mieScattering: number;
  mieAbsorption: number;
  mieScaleHeight: number;
  absorption: readonly [number, number, number];
  absorptionPeakHeight: number;
  absorptionHalfWidth: number;
  multipleScattering: number;
  aerialPerspectiveDistanceScale: number;
  aerialPerspectiveStartDepth: number;
  aerialPerspectiveQuality: 'rgb' | 'fast';
  fastAerialDepth: 4 | 8 | 16;
  skyViewSampleCountMin: number;
  skyViewSampleCountMax: number;
  transmittanceSmallFormat: boolean;
  sampleCountMaxPerSlice: number;
  skyAtmosphereAffectsHeightFog: boolean;
  heightFogContribution: number;
  backgroundOnly: boolean;
  capture: AtmosphereSkyCaptureSettings;
}

function createInitialAtmosphereSunState(options: AtmosphereSkyKernelFeatureOptions) {
  return {
    explicitSunDir: options.sunDirection,
    explicitSunColor: options.sunColor,
    explicitSunIntensity: options.sunIntensity,
    sunColor: options.sunColor ?? ([1.0, 1.0, 1.0] as const),
    sunIntensity: options.sunIntensity ?? 1.8,
    skyLuminanceFactor: options.skyLuminanceFactor ?? ([1.0, 1.0, 1.0] as const),
    turbidity: options.turbidity ?? 2.2,
    mieAnisotropy: options.mieAnisotropy ?? 0.8,
    groundColor: options.groundColor ?? ([0.4, 0.4, 0.4] as const),
    exposureScale: options.exposureScale ?? 1.0,
    sunAngularRadius: options.sunAngularRadius,
    physical: options.physical !== false,
    backgroundOnly: options.backgroundOnly === true,
    capture: DEFAULT_CAPTURE,
  };
}

function createInitialAtmosphereMediumState(options: AtmosphereSkyKernelFeatureOptions) {
  return {
    planetRadius: options.planetRadius ?? 6_360_000,
    atmosphereHeight: options.atmosphereHeight ?? 60_000,
    rayleighScattering: options.rayleighScattering ?? ([5.802e-6, 13.558e-6, 33.1e-6] as const),
    rayleighScaleHeight: options.rayleighScaleHeight ?? 8_000,
    mieScattering: options.mieScattering ?? 3.996e-6,
    mieAbsorption: options.mieAbsorption ?? 0.444e-6,
    mieScaleHeight: options.mieScaleHeight ?? 1_200,
    absorption: options.absorption ?? ([0.65e-6, 1.881e-6, 0.085e-6] as const),
    absorptionPeakHeight: options.absorptionPeakHeight ?? 25_000,
    absorptionHalfWidth: options.absorptionHalfWidth ?? 15_000,
    multipleScattering: options.multipleScattering ?? 1,
  };
}

export function createInitialAtmosphereState(
  options: AtmosphereSkyKernelFeatureOptions,
): AtmosphereMutableState {
  // Defaults aligned to USkyAtmosphereComponent.
  return {
    ...createInitialAtmosphereSunState(options),
    ...createInitialAtmosphereMediumState(options),
    aerialPerspectiveDistanceScale: options.aerialPerspectiveDistanceScale ?? 1,
    // USkyAtmosphereComponent:AerialPerspectiveStartDepth = 0.1 km (100 m).
    aerialPerspectiveStartDepth: options.aerialPerspectiveStartDepth ?? 100,
    aerialPerspectiveQuality: options.aerialPerspectiveQuality ?? ('rgb' as const),
    fastAerialDepth: options.fastAerialDepth ?? (16 as const),
    skyViewSampleCountMin: options.skyViewSampleCountMin ?? 4,
    skyViewSampleCountMax: options.skyViewSampleCountMax ?? 32,
    transmittanceSmallFormat: options.transmittanceSmallFormat ?? false,
    sampleCountMaxPerSlice: options.sampleCountMaxPerSlice ?? 2,
    skyAtmosphereAffectsHeightFog: options.skyAtmosphereAffectsHeightFog ?? true,
    heightFogContribution: Math.max(0, options.heightFogContribution ?? 1),
  };
}

export function applySunAndSurfaceParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.sunDirection !== undefined) state.explicitSunDir = p.sunDirection;
  if (p.sunColor !== undefined) {
    state.explicitSunColor = p.sunColor;
    state.sunColor = p.sunColor;
  }
  if (p.sunIntensity !== undefined) {
    state.explicitSunIntensity = p.sunIntensity;
    state.sunIntensity = p.sunIntensity;
  }
  if (p.skyLuminanceFactor !== undefined) state.skyLuminanceFactor = p.skyLuminanceFactor;
  if (p.turbidity !== undefined) state.turbidity = p.turbidity;
  if (p.mieAnisotropy !== undefined) state.mieAnisotropy = p.mieAnisotropy;
  if (p.groundColor !== undefined) state.groundColor = p.groundColor;
  if (p.exposureScale !== undefined) state.exposureScale = p.exposureScale;
  if ('sunAngularRadius' in p) state.sunAngularRadius = p.sunAngularRadius;
  if (p.physical !== undefined) state.physical = p.physical;
  if (p.backgroundOnly !== undefined) state.backgroundOnly = p.backgroundOnly;
}

export function applyMediumOpticsParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.planetRadius !== undefined) state.planetRadius = p.planetRadius;
  if (p.atmosphereHeight !== undefined) state.atmosphereHeight = p.atmosphereHeight;
  if (p.rayleighScattering !== undefined) state.rayleighScattering = p.rayleighScattering;
  if (p.rayleighScaleHeight !== undefined) state.rayleighScaleHeight = p.rayleighScaleHeight;
  if (p.mieScattering !== undefined) state.mieScattering = p.mieScattering;
  if (p.mieAbsorption !== undefined) state.mieAbsorption = p.mieAbsorption;
  if (p.mieScaleHeight !== undefined) state.mieScaleHeight = p.mieScaleHeight;
  if (p.absorption !== undefined) state.absorption = p.absorption;
  if (p.absorptionPeakHeight !== undefined) state.absorptionPeakHeight = p.absorptionPeakHeight;
  if (p.absorptionHalfWidth !== undefined) state.absorptionHalfWidth = p.absorptionHalfWidth;
  if (p.multipleScattering !== undefined) state.multipleScattering = p.multipleScattering;
  if (p.aerialPerspectiveDistanceScale !== undefined) {
    state.aerialPerspectiveDistanceScale = p.aerialPerspectiveDistanceScale;
  }
  if (p.aerialPerspectiveStartDepth !== undefined) {
    state.aerialPerspectiveStartDepth = Math.max(0, p.aerialPerspectiveStartDepth);
  }
  if (p.sampleCountMaxPerSlice !== undefined)
    state.sampleCountMaxPerSlice = p.sampleCountMaxPerSlice;
  if (p.heightFogContribution !== undefined)
    state.heightFogContribution = Math.max(0, p.heightFogContribution);
  if (p.skyAtmosphereAffectsHeightFog !== undefined)
    state.skyAtmosphereAffectsHeightFog = p.skyAtmosphereAffectsHeightFog;
  if (p.aerialPerspectiveQuality !== undefined) {
    state.aerialPerspectiveQuality = p.aerialPerspectiveQuality;
  }
}

/**
 * Packs the canonical 1408-byte `@forgeax/engine-shader` `struct View` UBO (including
 * `AtmosphereMedium` at floats `[292..315]` and `atmosphereControl` at `[316..319]`) so every
 * canonical atmosphere WGSL shader executes directly on the single View ABI.
 */
export function packAtmosphereCloudShadowUniform(
  out: Float32Array,
  cloudShadow: KernelStandardCloudShadow | undefined,
  captureOriginZero: boolean,
  pvt: readonly [number, number, number] | undefined,
): void {
  if (captureOriginZero || cloudShadow === undefined) return;
  out[240] = cloudShadow.origin[0] + (pvt?.[0] ?? 0);
  out[241] = cloudShadow.origin[1] + (pvt?.[1] ?? 0);
  out[242] = cloudShadow.origin[2] + (pvt?.[2] ?? 0);
  out[243] = cloudShadow.depthMeters;
  out.set(cloudShadow.right, 244);
  out[247] = cloudShadow.strength;
  out.set(cloudShadow.up, 248);
  out[252] = cloudShadow.extentMeters;
  out[253] = cloudShadow.strength;
  out[254] = 0;
  out[255] = 2;
}

function packAtmosphereComposeFogUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  captureOriginZero: boolean,
  pvt: readonly [number, number, number] | undefined,
): void {
  const fog = frame.fog;
  if (captureOriginZero || fog === undefined || fog.mode === 'none') {
    out[289] = 0;
    out[320] = 0;
    out[321] = 1;
    out[324] = 0;
    return;
  }
  const fogColor = fog.color;
  out[284] = fogColor[0];
  out[285] = fogColor[1];
  out[286] = fogColor[2];
  const maxOp = fog.maxOpacity ?? 1;
  if (fog.mode === 'linear') {
    out[287] = fog.far ?? 100;
    out[288] = fog.near ?? 1;
    out[289] = -maxOp;
  } else if (fog.mode === 'exp2') {
    out[287] = -(fog.density ?? 0);
    out[288] = 0;
    out[289] = maxOp;
  } else {
    const falloff = fog.heightFalloff ?? 0;
    const heightShift =
      pvt !== undefined && falloff !== 0
        ? Math.exp(Math.max(-60, Math.min(60, falloff * pvt[1])))
        : 1;
    out[287] = (fog.density ?? 0) * heightShift;
    out[288] = falloff;
    out[289] = maxOp;
  }
  out[290] = 0;
  out[291] = frame.elapsedSeconds ?? 0;
  out[320] = 0;
  out[324] = 0;
  out[VIEW_FOG_CUTOFF_FLOAT] = Math.max(0, fog.cutoffDistance ?? 0);
  // Standard opaque passes already applied height fog; restrict compose fog to sky (`depth <= 0`).
  out[321] = 1;
}

function isOrthoAtmosphereProjection(
  camera: KernelStandardPipelineFrame['camera'],
  vp: Float32Array,
  isOrthoRange: number,
): boolean {
  if (camera.projection === 'orthographic' || isOrthoRange > 0.5) return true;
  if (vp.length < 16) return false;
  return (
    Math.abs(vp[3] ?? 0) < 1e-6 &&
    Math.abs(vp[7] ?? 0) < 1e-6 &&
    Math.abs(vp[11] ?? 0) < 1e-6 &&
    Math.abs((vp[15] ?? 0) - 1) < 1e-4
  );
}

function packAtmosphereSunAndCamera(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  sunDirScratch: [number, number, number],
  captureOriginZero: boolean,
): void {
  const primaryLight = resolveSunFromFrame(frame, state.explicitSunDir, sunDirScratch);
  const sl = Math.hypot(sunDirScratch[0], sunDirScratch[1], sunDirScratch[2]) || 1;
  // View.lightDir points FROM the light TOWARD the scene (`-sunDir`).
  out[16] = -sunDirScratch[0] / sl;
  out[17] = -sunDirScratch[1] / sl;
  out[18] = -sunDirScratch[2] / sl;
  out[19] = 0;

  // Couple outer-space illuminance & RGB color to the scene's primary directional light
  // (GetOuterSpaceIlluminance) unless explicitly overridden by caller options.
  const sunColor = state.explicitSunColor ?? primaryLight?.color ?? state.sunColor;
  const sunIntensity = state.explicitSunIntensity ?? primaryLight?.intensity ?? state.sunIntensity;
  const scale = sunIntensity * (captureOriginZero ? 1.0 : state.exposureScale);
  out[20] = sunColor[0] * scale;
  out[21] = sunColor[1] * scale;
  out[22] = sunColor[2] * scale;
  out[23] = frame.width;
  if (out.length >= TABLE_UNIFORM_FLOATS) {
    const second = frame.lights?.[resolveAtmosphereSunLightIndex(frame.lights, undefined, 1)];
    if (second?.direction !== undefined) {
      const [x, y, z] = second.direction;
      const norm = Math.hypot(x, y, z) || 1;
      out[352] = -x / norm;
      out[353] = -y / norm;
      out[354] = -z / norm;
      out[355] = captureOriginZero
        ? 0
        : second.sourceAngle !== undefined
          ? sunHalfAngleRadians(second.sourceAngle)
          : (second.shadowAngularRadius ??
            state.sunAngularRadius ??
            sunHalfAngleRadians(undefined));
      const intensity = second.intensity * (captureOriginZero ? 1 : state.exposureScale);
      out[356] = second.color[0] * intensity;
      out[357] = second.color[1] * intensity;
      out[358] = second.color[2] * intensity;
    }
    out.set(state.skyLuminanceFactor, 360);
    out[364] = Math.max(1, state.skyViewSampleCountMin);
    out[365] = Math.max(out[364], state.skyViewSampleCountMax);
    out[366] = captureOriginZero ? 1 : 0;
    out[367] = !captureOriginZero && usesWorldSkyAxis(frame, state) ? 1 : 0;
  }

  if (captureOriginZero) out.set(state.capture.position, 24);
  else {
    out[24] = frame.camera.position[0];
    out[25] = frame.camera.position[1];
    out[26] = frame.camera.position[2];
  }
  out[27] = frame.height;
}

function packAtmosphereMediumAndControl(
  out: Float32Array,
  state: AtmosphereMutableState,
  pvt: readonly [number, number, number] | undefined,
  captureOriginZero: boolean,
  primaryLight: KernelStandardLightInput | undefined,
): void {
  // Canonical `AtmosphereMedium` at floats `[292..315]` (SI m -> km / m^-1 -> km^-1).
  const off = VIEW_ATMOSPHERE_OFFSET;
  out[off + 0] = (pvt?.[0] ?? 0) * 0.001;
  out[off + 1] = (pvt?.[1] ?? 0) * 0.001;
  out[off + 2] = (pvt?.[2] ?? 0) * 0.001;
  out[off + 3] = state.planetRadius * 0.001;
  out[off + 4] = state.rayleighScattering[0] * 1000;
  out[off + 5] = state.rayleighScattering[1] * 1000;
  out[off + 6] = state.rayleighScattering[2] * 1000;
  out[off + 7] = state.rayleighScaleHeight * 0.001;
  out[off + 8] = state.mieScattering * 1000;
  out[off + 9] = state.mieAbsorption * 1000;
  out[off + 10] = state.mieScaleHeight * 0.001;
  out[off + 11] = state.mieAnisotropy;
  out[off + 12] = state.absorption[0] * 1000;
  out[off + 13] = state.absorption[1] * 1000;
  out[off + 14] = state.absorption[2] * 1000;
  out[off + 15] = state.absorptionPeakHeight * 0.001;
  out[off + 16] = state.groundColor[0];
  out[off + 17] = state.groundColor[1];
  out[off + 18] = state.groundColor[2];
  out[off + 19] = state.absorptionHalfWidth * 0.001;
  out[off + 20] = state.atmosphereHeight * 0.001;
  out[off + 21] = state.multipleScattering;
  out[off + 22] = Math.max(0, state.aerialPerspectiveStartDepth * 0.001);
  out[off + 23] = state.aerialPerspectiveDistanceScale;

  // `atmosphereControl` at floats `[316..319]`.
  const isFast = state.aerialPerspectiveQuality === 'fast';
  const aerialEnabled = !state.backgroundOnly && state.aerialPerspectiveDistanceScale > 0;
  out[316] = isFast ? -state.sampleCountMaxPerSlice : 0.0;
  const primaryHalfAngle =
    state.sunAngularRadius !== undefined
      ? state.sunAngularRadius
      : primaryLight?.sourceAngle !== undefined
        ? sunHalfAngleRadians(primaryLight.sourceAngle)
        : (primaryLight?.shadowAngularRadius ?? sunHalfAngleRadians(undefined));
  out[317] = captureOriginZero ? 0.0 : primaryHalfAngle;
  out[318] = 96.0;
  out[319] =
    (aerialEnabled ? 1 : 0) |
    2 |
    (state.skyAtmosphereAffectsHeightFog ? 0 : 8) |
    (isFast ? 16 | (state.fastAerialDepth << 8) : 0);
}

export function packAtmosphereViewUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  invVpScratch: Float32Array,
  sunDirScratch: [number, number, number],
  captureOriginZero = false,
  cloudShadow?: KernelStandardCloudShadow | undefined,
  useJitteredViewProj = false,
): void {
  out.fill(0);
  const vp = useJitteredViewProj
    ? frame.camera.viewProj
    : (frame.camera.unjitteredViewProj ?? frame.camera.viewProj);
  if (vp.length >= 16) {
    out.set(vp.subarray(0, 16), 0);
    kernelMat4Invert(vp, invVpScratch);
    out.set(invVpScratch, 44);
  } else {
    out[0] = out[5] = out[10] = out[15] = 1;
    out[44] = out[49] = out[54] = out[59] = 1;
  }

  const primaryLight = resolveSunFromFrame(frame, state.explicitSunDir, sunDirScratch);
  packAtmosphereSunAndCamera(out, frame, state, sunDirScratch, captureOriginZero);

  const projRange = extractProjectionNearFar(frame.camera);
  const isOrtho = isOrthoAtmosphereProjection(frame.camera, vp, projRange.isOrtho);
  out[228] = projRange.near;
  out[229] = projRange.far;
  out[230] = captureOriginZero || !isOrtho ? 0 : 1;
  out[231] = 0;

  const pvt = captureOriginZero ? undefined : frame.camera.preViewTranslation;
  packAtmosphereCloudShadowUniform(out, cloudShadow, captureOriginZero, pvt);
  packAtmosphereComposeFogUniform(out, frame, captureOriginZero, pvt);
  packAtmosphereMediumAndControl(out, state, pvt, captureOriginZero, primaryLight);

  out[VIEW_PRE_EXPOSURE_FLOAT] = captureOriginZero
    ? state.capture.realTimeCapture
      ? 1 / 256
      : 1
    : frame.preExposure !== undefined && Number.isFinite(frame.preExposure) && frame.preExposure > 0
      ? frame.preExposure
      : 1.0;
  out[351] = frame.camera.fogStartsAtMirror === true ? 1 : 0;
  if (
    !captureOriginZero &&
    frame.camera.fogStartsAtMirror === true &&
    frame.camera.clippingPlane !== undefined
  ) {
    out[256] = frame.camera.clippingPlane[0];
    out[257] = frame.camera.clippingPlane[1];
    out[258] = frame.camera.clippingPlane[2];
    out[259] = frame.camera.clippingPlane[3];
    out[280] = 1;
  }
}

function packSecondaryFogLight(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  source: KernelStandardPipelineFrame['atmosphereAerial'],
): void {
  const second = frame.lights?.[resolveAtmosphereSunLightIndex(frame.lights, undefined, 1)];
  if (second?.direction) {
    const norm = Math.hypot(...second.direction) || 1;
    const trans1 = groundSolarTransmittance(source ?? state, second.direction, true);
    for (let i = 0; i < 3; i++) {
      out[232 + i] = -(second.direction[i] ?? 0) / norm;
      out[236 + i] =
        (second.color[i] ?? 0) * second.intensity * state.exposureScale * (trans1[i] ?? 1);
    }
  }
}

function packAtmosphereComposeExpFog(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  sunDirScratch: [number, number, number],
  fog: NonNullable<KernelStandardPipelineFrame['fog']>,
): void {
  // This dedicated full-screen view does not evaluate SSR, reprojection, or subsurface IDs.
  // groundSolar holds ground irradiance and atmospheric weight; temporal/ssrParams carry the
  // secondary light, exponent, and directional start distance; subsurfaceProfiles[0] carries
  // (directionalInscatteringLuminance.rgb * Y(sunColor), hasPrimary).
  const source = frame.atmosphereAerial;
  const trans =
    source?.groundSolarTransmittance ?? groundSolarTransmittance(source ?? state, sunDirScratch);
  for (let i = 0; i < 3; i++) out[344 + i] = (out[20 + i] ?? 0) * (trans[i] ?? 1);
  out[347] = state.skyAtmosphereAffectsHeightFog ? state.heightFogContribution : 0;
  const hasPrimary = resolveAtmosphereSunLightIndex(frame.lights) >= 0;
  const dirLum = fog.directionalInscatteringLuminance;
  const sunLum =
    hasPrimary && dirLum
      ? atmosphereLightLuminance([out[20] ?? 0, out[21] ?? 0, out[22] ?? 0], 1)
      : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT] = dirLum ? Math.max(0, dirLum[0]) * sunLum : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 1] = dirLum ? Math.max(0, dirLum[1]) * sunLum : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 2] = dirLum ? Math.max(0, dirLum[2]) * sunLum : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 3] = hasPrimary ? 1 : 0;
  out[235] = Math.min(1000, Math.max(1e-6, fog.directionalInscatteringExponent ?? 4));
  out[239] = Math.max(0, fog.directionalInscatteringStartDistance ?? 100);
  // Dedicated fullscreen compose views never sample surface textures; carry exponential startDistance in float 348.
  out[348] = Math.max(0, fog.startDistance ?? 0);
  packSecondaryFogLight(out, frame, state, source);
}

export function packAtmosphereComposeViewUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  invVpScratch: Float32Array,
  sunDirScratch: [number, number, number],
  applyOpaqueFog: boolean,
): void {
  packAtmosphereViewUniform(out, frame, state, invVpScratch, sunDirScratch, false, undefined, true);
  if (frame.fog?.mode === 'exp') {
    packAtmosphereComposeExpFog(out, frame, state, sunDirScratch, frame.fog);
  } else {
    out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT] = 0;
    out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 1] = 0;
    out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 2] = 0;
    out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 3] = 0;
    out[348] = 0;
    out[347] = state.skyAtmosphereAffectsHeightFog ? state.heightFogContribution : 0;
  }
  if (applyOpaqueFog && frame.fog !== undefined && frame.fog.mode !== 'none') {
    out[321] = 0;
  }
}
