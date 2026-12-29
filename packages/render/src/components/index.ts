import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import {
  CUBE_CAMERA_UPDATE_ONCE,
  DepthOfFieldQualityValue,
  DepthOfFieldSideValue,
  DIRECTIONAL_LIGHT_SHAFT_DEFAULTS,
  DirectionalShadowFilterChoice,
  FogModeValue,
  LIGHTING_CHANNELS_DEFAULT,
  LineCapValue,
  LineWidthUnitsValue,
  PointShapeValue,
  PointSizeUnitsValue,
  REFLECTION_PROBE_UPDATE_ONCE,
} from '@forgeax/engine-render-kernel';

export {
  assertCameraViewData,
  assertRenderShortSide,
  CUBE_CAMERA_FACE_ORDER,
  CUBE_CAMERA_UPDATE_ONCE,
  type CubeCameraFace,
  cameraViewExtent,
  clippingPlanesData,
  DepthOfFieldQualityValue,
  DepthOfFieldSideValue,
  type DirectionalShadowFilterLabel,
  DirectionalShadowFilterValue,
  extractClippingPlanes,
  FogModeValue,
  type LensEffectsSnapshot,
  type LensFlareSnapshot,
  LIGHTING_CHANNELS_DEFAULT,
  type LineCap,
  LineCapValue,
  type LineWidthUnits,
  LineWidthUnitsValue,
  lineCapFromU32,
  lineWidthUnitsFromU32,
  MESH_DRAW_PARAMETER_FLOATS,
  type PointShape,
  PointShapeValue,
  type PointSizeUnits,
  PointSizeUnitsValue,
  pointShapeFromU32,
  pointSizeUnitsFromU32,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
  REFLECTION_PROBE_UPDATE_ONCE,
  type RenderTargetEnvironmentSource,
  resolveLensEffects,
  resolveLensFlare,
  validateChannelMask,
  validateRectAreaLightData,
} from '@forgeax/engine-render-kernel';

export { VolumetricCloudLayer, VolumetricCloudRendering } from './volumetric-cloud-layer';

const cf32 = <const D extends number>(d: D) => ({ type: 'f32', default: d }) as const;
const cu32 = <const D extends number>(d: D) => ({ type: 'u32', default: d }) as const;
const ci32 = <const D extends number>(d: D) => ({ type: 'i32', default: d }) as const;
const cbool = <const D extends boolean>(d: D) => ({ type: 'bool', default: d }) as const;
const cvec3 = (x: number, y: number, z: number) =>
  ({ type: 'array<f32, 3>', default: new Float32Array([x, y, z]) }) as const;
const cvec4 = (x: number, y: number, z: number, w: number) =>
  ({ type: 'array<f32, 4>', default: new Float32Array([x, y, z, w]) }) as const;

export const Atmosphere = defineComponent('Atmosphere', {
  backgroundOnly: cbool(false),
  planetRadius: cf32(6_360_000),
  atmosphereHeight: cf32(60_000),
  rayleighScattering: cvec3(5.802e-6, 13.558e-6, 33.1e-6),
  rayleighScaleHeight: cf32(8_000),
  mieScattering: cf32(3.996e-6),
  mieAbsorption: cf32(0.444e-6),
  mieScaleHeight: cf32(1_200),
  mieAnisotropy: cf32(0.8),
  absorption: cvec3(0.65e-6, 1.881e-6, 0.085e-6),
  absorptionPeakHeight: cf32(25_000),
  absorptionHalfWidth: cf32(15_000),
  groundAlbedo: cvec3(0.4, 0.4, 0.4),
  multipleScattering: cf32(1),
  transmittanceMinLightElevationDegrees: cf32(-90),
  sunAngularRadius: cf32(0.004675),
  skyLuminanceFactor: cvec3(1, 1, 1),
  heightFogContribution: cf32(1),
  skyViewSampleCountMin: cf32(4),
  skyViewSampleCountMax: cf32(32),
  /** Full atmosphere integration, independent of the fast SkyView LUT. */
  rayMarchSampleCountMin: cf32(2),
  rayMarchSampleCountMax: cf32(32),
  rayMarchDistanceToMaxSamplesMeters: cf32(150_000),
  transmittanceSmallFormat: cbool(false),
  /** Number of slices in the fast aerial volume. Zero uses the device quality profile. */
  aerialPerspectiveDepth: cu32(0),
  aerialPerspectiveStart: cf32(100),
  aerialPerspectiveDistanceScale: cf32(1),
});
export const CameraView = defineComponent('CameraView', {
  viewport: cvec4(0, 0, 1, 1),
  order: ci32(0),
  resolutionScale: cf32(1),
  maxRenderShortSide: cu32(0),
  updateInterval: cu32(1),
  enabled: cbool(true),
});
export type CameraViewData = ShapeOf<SchemaOf<typeof CameraView>>;
export const CapsuleShadow = defineComponent('CapsuleShadow', {});
export const ClippingPlanes = defineComponent('ClippingPlanes', {
  planes: { type: 'array<f32, 24>' },
  count: cu32(0),
  intersection: cbool(false),
  clipShadows: cbool(false),
  caps: cbool(false),
});
export type ClippingPlanesData = ShapeOf<SchemaOf<typeof ClippingPlanes>>;
export const CubeCamera = defineComponent('CubeCamera', {
  target: { type: 'shared<RenderTarget>', simulationTransient: true },
  near: cf32(0.1),
  far: cf32(100),
  updateIntent: cf32(CUBE_CAMERA_UPDATE_ONCE),
  requestVersion: cu32(0),
  faceBudget: cu32(1),
});
export const DepthOfField = defineComponent('DepthOfField', {
  focusDistance: cf32(8),
  fStop: cf32(2.8),
  sensorHeight: cf32(0.024),
  maxRadiusPixels: cf32(16),
  quality: cf32(DepthOfFieldQualityValue.medium),
  blurSide: cf32(DepthOfFieldSideValue.both),
});
export type DepthOfFieldData = ShapeOf<SchemaOf<typeof DepthOfField>>;
export const DirectionalLight = defineComponent('DirectionalLight', {
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  direction: { type: 'array<f32, 3>' },
  color: cvec3(1, 1, 1),
  useTemperature: cbool(false),
  temperature: cf32(6500),
  atmosphereSunLight: cbool(true),
  atmosphereSunLightIndex: cu32(0),
  perPixelAtmosphereTransmittance: cbool(false),
  castShadowsOnClouds: cbool(false),
  castShadowsOnAtmosphere: cbool(false),
  castCloudShadows: cbool(false),
  cloudShadowExtentMeters: cf32(150_000),
  cloudShadowMapResolutionScale: cf32(1),
  cloudShadowRaySampleCountScale: cf32(1),
  cloudShadowStrength: cf32(1),
  cloudShadowOnAtmosphereStrength: cf32(1),
  cloudShadowOnSurfaceStrength: cf32(1),
  cloudShadowDepthBiasMeters: cf32(0),
  cloudScatteredLuminanceScale: cvec3(1, 1, 1),
  intensity: cf32(1),
  indirectLightingIntensity: cf32(1),
  castShadow: cbool(false),
  lightShaftOcclusion: cbool(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.lightShaftOcclusion),
  occlusionMaskDarkness: cf32(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.occlusionMaskDarkness),
  occlusionDepthRange: cf32(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.occlusionDepthRange),
  lightShaftBloom: cbool(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.lightShaftBloom),
  bloomScale: cf32(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.bloomScale),
  bloomThreshold: cf32(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.bloomThreshold),
  bloomMaxBrightness: cf32(DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.bloomMaxBrightness),
  bloomTint: cvec3(...DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.bloomTint),
  lightShaftOverrideDirection: cvec3(
    ...DIRECTIONAL_LIGHT_SHAFT_DEFAULTS.lightShaftOverrideDirection,
  ),
  cascadeCount: cf32(3),
  splitLambda: cf32(0.5),
  cascadeBlend: cf32(0.2),
  shadowMapAspect: cf32(1),
  shadowCasterChannels: { type: 'f64', default: 0xffffffff },
  shadowAutoUpdate: cbool(true),
  shadowRevision: { type: 'f64', default: 0 },
  mapSize: cf32(2048),
  depthBias: cf32(0.00001),
  normalBias: cf32(0),
  shadowDistance: cf32(200),
  shadowFilter: {
    type: 'enum',
    default: DirectionalShadowFilterChoice.auto,
    labels: DirectionalShadowFilterChoice,
  },
  shadowAngularRadius: cf32(0.00465),
  maxPenumbraTexels: cf32(32),
  shadowProjection: { type: 'enum', labels: { cascaded: 0, matrix: 1 }, default: 0 },
  shadowViewProjection: { type: 'array<f32, 16>' },
  shadowBiasMode: { type: 'enum', labels: { receiverPlane: 0, constant: 1 }, default: 0 },
  shadowRadius: cf32(1),
  shadowIntensity: cf32(1),
  staggerCascades: cbool(false),
  staticShadowCache: cbool(false),
  contactShadowLength: cf32(0),
  sourceAngle: { type: 'f32', default: 0.5357 },
});
export type DirectionalShadowQuality =
  | { readonly kind: 'pcf'; readonly kernel: 1 | 3 | 5 }
  | { readonly kind: 'pcf-vogel' }
  | { readonly kind: 'pcf-soft' }
  | { readonly kind: 'pcf-mobile-3' }
  | (Readonly<Record<'angularRadiusRadians' | 'maxPenumbraTexels', number>> & {
      readonly kind: 'pcss';
      readonly preset: 'medium' | 'high';
    });
export const Fog = defineComponent('Fog', {
  color: cvec3(0, 0, 0),
  density: cf32(0.002 * Math.LN2 * Math.LN2),
  heightFalloff: cf32(0.02 * Math.LN2),
  maxOpacity: cf32(1),
  mode: { type: 'enum', default: FogModeValue.exp, labels: FogModeValue },
  near: cf32(0),
  far: cf32(100),
  /** Zero disables the distance cut. */
  cutoffDistance: cf32(0),
  skyOpacity: cf32(1),
  sunScatter: cf32(0),
  directionalInscatteringExponent: cf32(4),
  directionalInscatteringStartDistance: cf32(100),
});
export const GpuMeshVertexSource = defineComponent('GpuMeshVertexSource', {
  feature: { type: 'string' },
  resource: { type: 'string' },
});
export const Layer = defineComponent('Layer', { value: ci32(0) });
export const LensEffects = defineComponent('LensEffects', {
  vignetteIntensity: cf32(0),
  vignetteCosineFourth: cbool(false),
  vignetteRadius: cf32(0.5),
  vignetteSoftness: cf32(0.5),
  vignetteColor: cvec3(0, 0, 0),
  chromaticAberration: cf32(0),
  chromaticAberrationStartOffset: cf32(0),
  grainIntensity: cf32(0),
  grainSize: cf32(1),
});
export type LensEffectsData = ShapeOf<SchemaOf<typeof LensEffects>>;
const DEFAULT_GHOST_TINTS = new Float32Array([
  1, 0.8, 0.4, 1, 1, 0.6, 0.8, 0.8, 1, 0.5, 1, 0.4, 0.5, 0.8, 1, 0.9, 1, 0.8, 1, 0.8, 0.4, 0.9, 0.7,
  0.7,
]);
const DEFAULT_GHOST_SCALES = new Float32Array(
  [0.6, 0.53, 0.46, 0.39, 0.31, 0.27, 0.22, 0.15].map((alpha) => alpha * 7 - 3.5),
);
export const LensFlare = defineComponent('LensFlare', {
  intensity: cf32(1),
  threshold: cf32(8),
  bokehSize: cf32(3),
  tint: cvec3(1, 1, 1),
  ghostTints: { type: 'array<f32, 24>', default: DEFAULT_GHOST_TINTS },
  ghostScales: { type: 'array<f32, 8>', default: DEFAULT_GHOST_SCALES },
});
export type LensFlareData = ShapeOf<SchemaOf<typeof LensFlare>>;
export const Lines = defineComponent('Lines', {
  width: cf32(1),
  widthUnits: { type: 'enum', default: LineWidthUnitsValue.pixels, labels: LineWidthUnitsValue },
  cap: { type: 'enum', default: LineCapValue.butt, labels: LineCapValue },
  dashSize: cf32(1),
  gapSize: cf32(0),
  dashOffset: cf32(0),
});
export const MeshDrawParameters = defineComponent('MeshDrawParameters', {
  x: 'f32',
  y: 'f32',
  z: 'f32',
  w: 'f32',
  extraX: 'f32',
  extraY: 'f32',
  extraZ: 'f32',
  extraW: 'f32',
});
export const MeshFilter = defineComponent('MeshFilter', {
  assetHandle: { type: 'asset<mesh>' },
});
export const MeshRenderer = defineComponent('MeshRenderer', {
  renderLayers: { type: 'f64', default: 1 },
  frustumCulled: cbool(true),
  rayTracingFarField: cbool(false),
  rayTracingMinLod: { type: 'u32', default: 0 },
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  tint: { type: 'array<f32, 4>', default: new Float32Array([1, 1, 1, 1]) },
  materials: { type: 'array<asset<material>>', default: [] },
  preparePipelines: cbool(false),
});
/** Resolve this contrast scale from the current post-processing quality, or 1 without a default. */
export const LOCAL_EXPOSURE_INHERIT = -1;
export const LocalExposure = defineComponent('LocalExposure', {
  highlightContrastScale: cf32(1),
  shadowContrastScale: cf32(1),
  detailStrength: cf32(1),
  blurredLuminanceBlend: cf32(0.6),
  blurredLuminanceKernelSizePercent: cf32(50),
  middleGreyBias: cf32(0),
});
export type LocalExposureData = ShapeOf<SchemaOf<typeof LocalExposure>>;
export const MotionBlur = defineComponent('MotionBlur', {
  shutterAngle: cf32(180),
  maxRadiusPixels: cf32(32),
  sampleCount: cf32(8),
  targetFps: cf32(60),
});
export const PlanarReflection = defineComponent('PlanarReflection', {
  target: { type: 'shared<RenderTarget>', simulationTransient: true },
  normal: cvec3(0, 1, 0),
  distance: cf32(0),
  clipBias: cf32(0.001),
  // UE 5.9 UPlanarReflectionComponent::NormalDistortionStrength = 500 cm (5.0 m).
  distortion: cf32(5.0),
  // UE 5.9 UPlanarReflectionComponent::PrefilterRoughness = 0.01, PrefilterRoughnessDistance = 10000 cm (100 m).
  prefilterRoughness: cf32(0.01),
  prefilterRoughnessDistance: cf32(100),
  distanceFadeStartM: cf32(0.6),
  distanceFadeEndM: cf32(1),
  angleFadeStartDegrees: cf32(20),
  angleFadeEndDegrees: cf32(30),
  captureCullMask: cu32(0xffffffff),
  captureExtraFovDegrees: cf32(6),
  resolutionScale: cf32(1),
  generateMipmaps: cbool(true),
  updateIntervalFrames: cu32(1),
  requestVersion: cu32(0),
});
export type PlanarReflectionData = ShapeOf<SchemaOf<typeof PlanarReflection>>;
export const PointLightShadow = defineComponent('PointLightShadow', {
  shadowProjection: { type: 'enum', labels: { light: 0, fixed: 1 }, default: 0 },
  shadowPosition: { type: 'array<f32, 3>' },
  shadowCasterChannels: { type: 'f64', default: 0xffffffff },
  staticShadowCache: cbool(false),
  shadowAutoUpdate: cbool(true),
  shadowRevision: { type: 'f64', default: 0 },
  mapSize: cf32(512),
  depthBias: cf32(0.08),
  normalBias: cf32(0.6),
  nearPlane: cf32(0.5),
  farPlane: cf32(500),
  pcfKernelSize: cf32(3),
  shadowFilter: { type: 'enum', labels: { basic: 1, pcfVogel: 6 }, default: 6 },
  shadowBiasMode: { type: 'enum', labels: { cubeTexel: 0, constant: 1 }, default: 0 },
  shadowIntensity: cf32(1),
});
export const PointLight = defineComponent('PointLight', {
  volumetricScatteringIntensity: cf32(1),
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  color: cvec3(1, 1, 1),
  useTemperature: cbool(false),
  temperature: cf32(6500),
  intensity: cf32(1),
  indirectLightingIntensity: cf32(1),
  range: cf32(Number.POSITIVE_INFINITY),
  decay: { type: 'f64', default: 2 },
  iesProfile: { type: 'asset<ies-profile>' },
  sourceRadius: cf32(0),
  sourceLength: cf32(0),
});
export const Points = defineComponent('Points', {
  size: cf32(4),
  minPixelSize: cf32(0),
  sizeUnits: { type: 'enum', default: PointSizeUnitsValue.pixels, labels: PointSizeUnitsValue },
  shape: { type: 'enum', default: PointShapeValue.square, labels: PointShapeValue },
});
export const PostProcessParams = defineComponent('PostProcessParams', {
  shader: 'string',
  data: 'array<u8>',
});
export const ProjectedDecal = defineComponent('ProjectedDecal', {
  material: { type: 'asset<material>' },
  order: ci32(0),
  opacity: cf32(1),
  normalThreshold: cf32(0),
  colorOpacity: cf32(1),
  normalOpacity: cf32(1),
  roughnessOpacity: cf32(1),
});
export const RectAreaLight = defineComponent('RectAreaLight', {
  volumetricScatteringIntensity: cf32(1),
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  color: cvec3(1, 1, 1),
  useTemperature: cbool(false),
  temperature: cf32(6500),
  intensity: cf32(1),
  indirectLightingIntensity: cf32(1),
  width: cf32(10),
  height: cf32(10),
  range: cf32(Number.POSITIVE_INFINITY),
  castShadow: cbool(false),
  sourceTexture: { type: 'asset<texture>' },
  iesProfile: { type: 'asset<ies-profile>' },
});
export const ReflectionProbe = defineComponent('ReflectionProbe', {
  halfExtents: cvec3(1, 1, 1),
  priority: cf32(0),
  boxProjection: cbool(false),
  intensity: cf32(1),
  resolution: cu32(256),
  updateIntent: cf32(REFLECTION_PROBE_UPDATE_ONCE),
  invalidationVersion: cu32(0),
});
export const RenderFeatureEnvironment = defineComponent('RenderFeatureEnvironment', {
  feature: { type: 'string' },
  sky: { type: 'string' },
  skySh: { type: 'string' },
  prefilter: { type: 'string' },
});
export const RenderTargetEnvironment = defineComponent('RenderTargetEnvironment', {
  source: { type: 'shared<RenderTargetEnvironmentSource>', simulationTransient: true },
});
export const SceneInstance = defineComponent('SceneInstance', {
  source: { type: 'asset<scene>' },
  mapping: { type: 'array<entity>' },
  state: { type: 'unique<SceneInstanceState>', shape: 'nested' },
});
export const ScreenSpaceReflection = defineComponent('ScreenSpaceReflection', {
  maxDistance: cf32(1),
  thickness: cf32(0.1),
  maxRoughness: cf32(0.6),
});
export type ScreenSpaceReflectionData = ShapeOf<SchemaOf<typeof ScreenSpaceReflection>>;
export const ShadowParticipation = defineComponent('ShadowParticipation', {
  channels: { type: 'f64', default: 0xffffffff },
  cast: cbool(true),
  receive: cbool(true),
});
/**
 * Linear RGB and scalar intensity. A solid sky emits color × intensity in all
 * directions. An environment image or captured atmosphere replaces the solid sky.
 */
export const Skylight = defineComponent('Skylight', {
  realTimeCapture: cbool(false),
  timeSlice: cbool(true),
  cloudResolutionDivider: cu32(2),
  lowerHemisphereIsSolidColor: cbool(true),
  lowerHemisphereColor: cvec3(0, 0, 0),
  cloudAmbientOcclusion: cbool(false),
  cloudAmbientOcclusionExtentMeters: cf32(150_000),
  cloudAmbientOcclusionStrength: cf32(1),
  cloudAmbientOcclusionMapResolutionScale: cf32(1),
  cloudAmbientOcclusionApertureScale: cf32(0.05),
  equirect: { type: 'asset<equirect>', simulationTransient: true },
  generatedEquirect: { type: 'asset<gpu-texture>', simulationTransient: true },
  color: cvec3(1, 1, 1),
  intensity: cf32(1.0),
  rotation: cvec4(0, 0, 0, 1),
});
export const SortKey = defineComponent('SortKey', { value: cf32(0) });
export const SpotLight = defineComponent('SpotLight', {
  volumetricScatteringIntensity: cf32(1),
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  direction: { type: 'array<f32, 3>' },
  color: cvec3(1, 1, 1),
  useTemperature: cbool(false),
  temperature: cf32(6500),
  intensity: cf32(1),
  indirectLightingIntensity: cf32(1),
  range: cf32(Number.POSITIVE_INFINITY),
  decay: { type: 'f64', default: 2 },
  innerConeDeg: cf32(0),
  outerConeDeg: cf32(60),
  iesProfile: { type: 'asset<ies-profile>' },
  cookie: { type: 'asset<texture>' },
  rollDeg: cf32(0),
  castShadow: cbool(false),
  /** Also allow this spot's shadow map to occlude explicitly linked fog. */
  castVolumetricShadow: cbool(false),
  shadowMapAspect: cf32(1),
  shadowCasterChannels: { type: 'f64', default: 0xffffffff },
  staticShadowCache: cbool(false),
  shadowAutoUpdate: cbool(true),
  shadowRevision: { type: 'f64', default: 0 },
  mapSize: cf32(1024),
  depthBias: cf32(0.00001),
  normalBias: cf32(0.05),
  nearPlane: cf32(0.5),
  farPlane: cf32(500),
  pcfKernelSize: cf32(3),
  shadowFilter: { type: 'enum', labels: { basic: 1, pcfVogel: 6, pcfSoft: 7 }, default: 6 },
  shadowBiasMode: { type: 'enum', labels: { facingNormal: 0, constant: 1 }, default: 0 },
  shadowProjection: { type: 'enum', labels: { cone: 0, matrix: 1 }, default: 0 },
  shadowViewProjection: { type: 'array<f32, 16>' },
  shadowIntensity: cf32(1),
  projector: { type: 'asset<texture>', simulationTransient: true },
  sourceRadius: cf32(0),
  sourceLength: cf32(0),
});
export * from './ambient-occlusion';
export * from './camera';
export * from './dynamic-resolution';
export { Instances } from './instances';
export * from './light-function';
export * from './skybox-background';
export * from './visibility';
