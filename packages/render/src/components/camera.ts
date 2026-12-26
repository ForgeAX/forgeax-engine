import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import {
  ANTIALIAS_INHERIT,
  BLOOM_QUALITY_HIGH,
  buildCameraBasePod,
  CAMERA_EXPOSURE_MODE_MANUAL,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  CAMERA_PROJECTION_PERSPECTIVE,
  type CameraBuilderCommonOpts,
  TONEMAP_FILMIC,
  TRANSPARENCY_SORTED,
  validateCameraPerspectiveFov,
} from '@forgeax/engine-render-kernel';

export {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  type Antialias,
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_MIDDLE_GREY,
  assertCameraProjectionOffset,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  BLOOM_QUALITY_HIGH,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  type BloomEnabled,
  type BloomQuality,
  bloomEnabledFromF32,
  bloomQualityFromF32,
  CAMERA_BLOOM_INTENSITY_MAX,
  CAMERA_BLOOM_INTENSITY_MIN,
  CAMERA_BLOOM_RADIUS_MAX,
  CAMERA_BLOOM_RADIUS_MIN,
  CAMERA_BLOOM_SMOOTH_WIDTH_MAX,
  CAMERA_BLOOM_SMOOTH_WIDTH_MIN,
  CAMERA_BLOOM_THRESHOLD_MAX,
  CAMERA_BLOOM_THRESHOLD_MIN,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  CAMERA_PROJECTION_ASYMMETRIC_FOV,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  CAMERA_PROJECTION_PERSPECTIVE,
  CAMERA_TEMPERATURE_MAX,
  CAMERA_TEMPERATURE_MIN,
  CAMERA_TINT_MAX,
  CAMERA_TINT_MIN,
  CameraError,
  type CameraErrorCode,
  type CameraErrorDetail,
  type CameraExposure,
  type CameraProjection,
  cameraExposureColumns,
  cameraExposureFromColumns,
  cameraProjectionFromF32,
  POST_PROCESS_SCALABILITY_TIERS,
  type PostProcessScalabilityBudgets,
  type PostProcessScalabilityTier,
  type PostProcessScalabilityTierConfig,
  resolveCameraAntialias,
  resolvePostProcessScalabilityBudgets,
  resolvePostProcessScalabilityTier,
  type ScalabilityPlatform,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_CINEON,
  TONEMAP_FILMIC,
  TONEMAP_LINEAR,
  TONEMAP_NEUTRAL,
  TONEMAP_NONE,
  TONEMAP_REINHARD,
  TONEMAP_REINHARD_EXTENDED,
  type Tonemap,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
  tonemapFromF32,
  validateCameraBloom,
  validateCameraColorGrading,
  validateCameraExposure,
  validateCameraPerspectiveFov,
} from '@forgeax/engine-render-kernel';

const cf32 = <const D extends number>(d: D) => ({ type: 'f32', default: d }) as const;
const cu32 = <const D extends number>(d: D) => ({ type: 'u32', default: d }) as const;
const cbool = <const D extends boolean>(d: D) => ({ type: 'bool', default: d }) as const;

export const Camera = defineComponent('Camera', {
  cullMask: { type: 'f64', default: 0xffffffff },
  orderOpaqueByLayer: cbool(false),
  fov: { type: 'f32' },
  aspect: { type: 'f32' },
  near: cf32(0.1),
  far: cf32(2000),
  projection: cf32(0),
  projectionOffset: { type: 'array<f32, 2>', default: new Float32Array([0, 0]) },
  left: cf32(-1),
  right: cf32(1),
  bottom: cf32(-1),
  top: cf32(1),
  postProcessing: cbool(true),
  postEffects: { type: 'array<asset<material>>', default: [] },
  tonemap: cf32(TONEMAP_FILMIC),
  exposure: cf32(1.0),
  // Raw Camera columns currently default to Manual / compensationEv=0 / rangeEv=[-8, 8]
  // (distinct from reference new-project Histogram / +1.0 EV / [-10, 20] defaults).
  // Opt into 64-bin Histogram Eye Adaptation via CAMERA_EXPOSURE_MODE_AUTO or
  // perspective({ exposure: { kind: 'auto', ... } }) (which defaults compensationEv to +1.0 EV).
  exposureMode: cf32(CAMERA_EXPOSURE_MODE_MANUAL),
  compensationEv: cf32(0),
  rangeEv: { type: 'array<f32, 2>', default: new Float32Array([-8, 8]) },
  rates: { type: 'array<f32, 2>', default: new Float32Array([3, 1]) },
  whitePoint: cf32(4.0),
  temperature: cf32(6504),
  tint: cf32(0),
  colorLut: { type: 'asset<texture>', default: 0 as never },
  generatedColorLut: { type: 'asset<gpu-texture>', default: 0 as never },
  colorLutStrength: cf32(1),
  antialias: cf32(ANTIALIAS_INHERIT),
  taaFlickering: cf32(1),
  transparency: cf32(TRANSPARENCY_SORTED),
  historyVersion: cu32(0),
  bloom: cf32(0),
  bloomQuality: cf32(BLOOM_QUALITY_HIGH),
  bloomThreshold: cf32(-1),
  bloomIntensity: cf32(0.5),
  bloomSmoothWidth: cf32(0.01),
  bloomRadius: cf32(0),
  target: { type: 'shared<RenderTarget>', simulationTransient: true },
  targetLayer: cu32(0),
  clearColor: { type: 'array<f32, 4>', default: new Float32Array([0, 0, 0, 0]) },
  autoAspect: cbool(true),
});

export type CameraData = ShapeOf<SchemaOf<typeof Camera>>;
type CameraPod = CameraData;

type CameraCommonOpts = CameraBuilderCommonOpts<
  CameraPod['postEffects'],
  CameraPod['colorLut'],
  CameraPod['generatedColorLut']
>;
type CameraPerspectiveOpts = CameraCommonOpts &
  Record<'fov' | 'aspect', number> & { autoAspect?: boolean };
type CameraOrthographicOpts = CameraCommonOpts &
  Record<'left' | 'right' | 'bottom' | 'top', number>;

const cameraColumnDefaults = Object.freeze(
  Object.fromEntries(
    Object.entries(Camera.fields).flatMap(([key, field]) =>
      'default' in field && field.default !== undefined ? [[key, field.default]] : [],
    ),
  ),
) as Readonly<CameraPod>;

export function perspective(opts: CameraPerspectiveOpts): CameraPod {
  return {
    ...buildCameraBasePod(cameraColumnDefaults, opts),
    fov: validateCameraPerspectiveFov(opts.fov),
    aspect: opts.aspect,
    projection: CAMERA_PROJECTION_PERSPECTIVE,
    ...(opts.autoAspect !== undefined ? { autoAspect: opts.autoAspect } : {}),
  };
}

export function orthographic(opts: CameraOrthographicOpts): CameraPod {
  return {
    ...buildCameraBasePod(cameraColumnDefaults, opts),
    fov: 0,
    aspect: 1,
    projection: CAMERA_PROJECTION_ORTHOGRAPHIC,
    left: opts.left,
    right: opts.right,
    bottom: opts.bottom,
    top: opts.top,
  };
}
