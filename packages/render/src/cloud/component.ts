import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import type { AssetHandle } from '@forgeax/engine-types';

const cf32 = (value: number) => ({ type: 'f32', default: value }) as const;
const cu32 = (value: number) => ({ type: 'u32', default: value }) as const;
const cbool = (value: boolean) => ({ type: 'bool', default: value }) as const;

// UVolumetricCloudComponent (5.10). ECS distances are meters. GroundAlbedo is linear,
// equivalent to the engine color conversion of the component's sRGB (170,170,170).
const ground = ((170 / 255 + 0.055) / 1.055) ** 2.4;
export const VolumetricCloudLayer = defineComponent('VolumetricCloudLayer', {
  enabled: cbool(true),
  material: { type: 'asset<cloud-material>' },
  materialInstance: {
    type: 'asset<cloud-material-instance>',
    default: 0 as AssetHandle<'cloud-material-instance'>,
  },
  bottomMeters: cf32(5000),
  thicknessMeters: cf32(10000),
  entryLimitMeters: cf32(350000),
  startDistanceMeters: cf32(0),
  /** 0 limits length within the layer, 1 limits distance from the camera. */
  traceLimitMode: cu32(0),
  traceLimitMeters: cf32(50000),
  planetRadiusMeters: cf32(6360000),
  groundAlbedo: { type: 'array<f32, 3>', default: new Float32Array([ground, ground, ground]) },
  perSampleTransmittance: cbool(false),
  skyLightCloudBottomOcclusion: cf32(0.5),
  viewSampleCountScale: cf32(1),
  reflectionViewSampleCountScale: cf32(1),
  shadowViewSampleCountScale: cf32(1),
  shadowReflectionViewSampleCountScale: cf32(1),
  shadowDistanceMeters: cf32(15000),
  stopTransmittance: cf32(0.005),
  rayleighStartMeters: cf32(0),
  rayleighFadeMeters: cf32(0),
  mieStartMeters: cf32(0),
  mieFadeMeters: cf32(0),
  holdout: cbool(false),
  renderInMainPass: cbool(true),
  visibleInRealTimeSkyCaptures: cbool(true),
});

/**
 * Optional renderer policy on the layer entity. Defaults follow VolumetricCloudRendering.cpp
 * and VolumetricRenderTarget.cpp. The scene quality group supplies the default ramp distance.
 */
export const VolumetricCloudRendering = defineComponent('VolumetricCloudRendering', {
  /** Scalar spatiotemporal blue noise. Square frames stacked vertically in a 2-D texture. */
  blueNoise: { type: 'asset<texture>', default: 0 as AssetHandle<'texture'> },
  /** Material clock. Omit the override to use World time. */
  timeSeconds: cf32(-1),
  /** -1 inherits the quality tier. A manual zero uses the one-centimeter minimum. */
  distanceToMaxSamplesMeters: cf32(-1),
  sampleMinCount: cu32(2),
  sampleClampCount: cu32(2147483647),
  viewRaySampleMaxCount: cf32(768),
  reflectionRaySampleMaxCount: cf32(80),
  shadowViewRaySampleMaxCount: cf32(80),
  shadowReflectionRaySampleMaxCount: cf32(24),
  stepSizeOnZeroConservativeDensity: cu32(1),
  disableCompute: cbool(false),
  enableAtmosphericLightsSampling: cbool(true),
  enableDistantSkyLightSampling: cbool(true),
  enableAerialPerspectiveSampling: cbool(true),
  highQualityAerialPerspective: cbool(false),
  enableLocalLightsSampling: cbool(false),
  localLightsShadowSampleCount: cf32(12),
  sampleAtmosphericLightShadowmap: cbool(true),
  applyFogOnAllPixel: cbool(false),
  applyFogLate: cbool(true),
  shadowMap: cbool(true),
  shadowSpatialFiltering: cu32(1),
  shadowTemporalNewFrameWeight: cf32(1),
  shadowTemporalLightRotationCutDegrees: cf32(10),
  skyAO: cbool(true),
  skyAOFiltering: cbool(true),
  skyAOTraceSampleCount: cu32(10),
  emptySpaceSkipping: cbool(false),
  emptySpaceSkippingVolumeDepthMeters: cf32(40000),
  emptySpaceSkippingStartTracingSliceBias: cf32(0),
  emptySpaceSkippingSampleCorners: cbool(true),
  /** Direct full-resolution tracing when false. */
  volumetricRenderTarget: cbool(true),
  mode: cu32(0),
  upsamplingMode: cu32(4),
  scale: cf32(1),
  reprojectionBoxConstraint: cbool(false),
  minimumDistanceToEnableReprojectionMeters: cf32(0),
  minimumDistanceToDisableDisocclusionMeters: cf32(5000),
});

export type CloudRenderSettings = Readonly<ShapeOf<SchemaOf<typeof VolumetricCloudRendering>>>;
export type CloudLayerSettings = Readonly<
  Omit<ShapeOf<SchemaOf<typeof VolumetricCloudLayer>>, 'material' | 'materialInstance' | 'enabled'>
>;
