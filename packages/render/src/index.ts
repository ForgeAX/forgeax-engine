export type {
  CameraViewInspection,
  ExternalTextureInvalidReason,
  ExternalTextureStateInvalidReason,
  FramebufferSnapshotData,
  FramebufferSnapshotFailedDetail,
  FramebufferSnapshotRegion,
  FramebufferSnapshotRequest,
  FramebufferSnapshotTicket,
  GeometryObservation,
  GiDiagnostics,
  GpuDrivenProductionInspection,
  GpuPassTimingEntry,
  GpuPassTimingError,
  GpuPassTimingFrame,
  GpuPassTimingObservation,
  GpuPassTimingOptions,
  GpuPassTimingRef,
  OutputColorSpace,
  OutputColorSpaceFallbackObservation,
  OutputColorSpaceReport,
  PostProcessScalabilityBudgets,
  PostProcessScalabilityTier,
  PostProcessScalabilityTierConfig,
  RenderAblation,
  RenderError,
  RenderErrorCode,
  RenderFeatureGraphInspection,
  RenderFrameCacheInspection,
  RenderingRequirements,
  RenderQualityLimits,
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetReadbackData,
  RenderTargetReadbackRequest,
  RenderTargetReadbackTicket,
  RenderTargetTextureSource,
  RenderTargetTextureSourceOptions,
  ScalabilityPlatform,
  ShadowRasterInspection,
  ShadowWorkloadObservation,
  SsrAdmissionIdentity,
  SsrDependenciesInspection,
  SsrSpatialInspection,
  StandardDynamicGiMode,
  StandardGiProfile,
  StandardLightShaftsProfile,
  StandardOpts,
  SurfaceMaterialOptions,
  TemporalResourceInspection,
  ViewportHitRequest,
  ViewportHitResult,
  ViewportOutputExtension,
  ViewportOutputInspection,
  ViewportOutputMode,
} from '@forgeax/engine-render-kernel';
export {
  type AsymmetricFovTangents,
  admitPointsLines,
  appliedOutputColorSpace,
  asymmetricPerspectiveReverseZ,
  buildCubeCameraFaceViews,
  type CapsuleShadowFallbackReason,
  type CapsuleShadowInspection,
  type CaptureFaceKind,
  type CubeCameraFaceView,
  type CubeCameraFaceViewInput,
  createSceneDataCatalog,
  DEFAULT_STANDARD_PROFILE,
  type DynamicGeometryCandidate,
  DynamicGeometryError,
  type DynamicGeometryOrdering,
  type DynamicGeometryReceipt,
  defaultViewportOutputInspection,
  displayP3,
  ExternalTextureInvalidError,
  ExternalTextureStateInvalidError,
  extractVolumetricFog,
  inspectPointShadow,
  inspectVolumetricFog,
  isOutputColorSpace,
  isViewportOutputMode,
  LightShaftsInvalidParameterError,
  type LinesStyleInput,
  Materials,
  MeshResidencyError,
  POST_PROCESS_SCALABILITY_TIERS,
  type PointShadowInspection,
  type PointsLinesAdmission,
  type PointsLinesAdmissionError,
  type PointsLinesAdmissionInput,
  type PointsLinesAdmissionLimits,
  type PointsStyleInput,
  type PreparedMeshResidency,
  parseRenderAblation,
  RendererContractFailureError,
  RendererOperationError,
  type RenderFeatureCapturePolicy,
  renderAblation,
  resolveLightShaftsProfile,
  resolvePostProcessScalabilityBudgets,
  resolvePostProcessScalabilityTier,
  resolveVisibleSurface,
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SHADOW_ATLAS_DEFAULT_LAYERS,
  setRenderAblation,
  srgb,
  VIEWPORT_OUTPUT_MODES,
  type VolumeRecoveryState,
  type VolumeSelectedLightFacts,
  type VolumetricFogExtract,
  type VolumetricFogInspection,
  type VolumetricFogInspectionInput,
  type VolumetricFogInspectionStatus,
  type VolumetricFogResourceFacts,
  type VolumetricFogResourceStage,
  validateDynamicGeometryMeshBudget,
  validateLightShaftsProfile,
  validateRenderProfile,
  volumetricFogImportance,
  XR_MOBILE_FORWARD_PROFILE,
} from '@forgeax/engine-render-kernel';
export { withClipping } from '@forgeax/engine-types';
export * from './assets/asset-decoders.js';
export * from './components/ambient-occlusion.js';
export type { Antialias, CameraExposure, Tonemap } from './components/camera';
export {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
  AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
  AUTO_EXPOSURE_MIDDLE_GREY,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  cameraExposureColumns,
  cameraExposureFromColumns,
  cameraProjectionFromF32,
  orthographic,
  perspective,
  resolveCameraAntialias,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_CINEON,
  TONEMAP_FILMIC,
  TONEMAP_LINEAR,
  TONEMAP_NEUTRAL,
  TONEMAP_NONE,
  TONEMAP_REINHARD,
  TONEMAP_REINHARD_EXTENDED,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
  validateCameraBloom,
} from './components/camera';
export * from './components/dynamic-resolution.js';
export {
  AMBIENT_OCCLUSION_INHERIT,
  AMBIENT_OCCLUSION_QUALITY_HIGH,
  AmbientOcclusion,
  type AmbientOcclusionData,
  Atmosphere,
  BLOOM_QUALITY_HIGH,
  type BloomEnabled,
  type BloomQuality,
  CAMERA_BLOOM_INTENSITY_MAX,
  CAMERA_BLOOM_INTENSITY_MIN,
  CAMERA_BLOOM_RADIUS_MAX,
  CAMERA_BLOOM_RADIUS_MIN,
  CAMERA_BLOOM_SMOOTH_WIDTH_MAX,
  CAMERA_BLOOM_SMOOTH_WIDTH_MIN,
  CAMERA_BLOOM_THRESHOLD_MAX,
  CAMERA_BLOOM_THRESHOLD_MIN,
  CAMERA_PROJECTION_ASYMMETRIC_FOV,
  CAMERA_TEMPERATURE_MAX,
  CAMERA_TEMPERATURE_MIN,
  CAMERA_TINT_MAX,
  CAMERA_TINT_MIN,
  type CameraData,
  CameraError,
  type CameraErrorCode,
  type CameraErrorDetail,
  type CameraProjection,
  CameraView,
  type CameraViewData,
  CapsuleShadow,
  ClippingPlanes,
  type ClippingPlanesData,
  CUBE_CAMERA_FACE_ORDER,
  CUBE_CAMERA_UPDATE_ONCE,
  CubeCamera,
  type CubeCameraFace,
  clippingPlanesData,
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  DepthOfField,
  type DepthOfFieldData,
  DepthOfFieldQualityValue,
  DepthOfFieldSideValue,
  DirectionalLight,
  type DirectionalShadowFilterLabel,
  DirectionalShadowFilterValue,
  type DirectionalShadowQuality,
  DynamicResolution,
  type DynamicResolutionData,
  Fog,
  FogModeValue,
  GpuMeshVertexSource,
  Instances,
  Layer,
  LensEffects,
  type LensEffectsData,
  type LensEffectsSnapshot,
  LensFlare,
  type LensFlareData,
  type LensFlareSnapshot,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  LIGHTING_CHANNELS_DEFAULT,
  LightFunction,
  type LightFunctionAtlasDebugPreviewLayout,
  LightFunctionAtlasSettings,
  type LightFunctionAtlasSettingsData,
  type LightFunctionAtlasSettingsPatch,
  type LightFunctionAtlasSlotResolution,
  type LineCap,
  LineCapValue,
  Lines,
  type LineWidthUnits,
  LineWidthUnitsValue,
  LOCAL_EXPOSURE_INHERIT,
  LocalExposure,
  type LocalExposureData,
  lineCapFromU32,
  lineWidthUnitsFromU32,
  MeshDrawParameters,
  MeshFilter,
  MeshRenderer,
  MotionBlur,
  PlanarReflection,
  type PlanarReflectionData,
  PointLight,
  PointLightShadow,
  type PointShape,
  PointShapeValue,
  type PointSizeUnits,
  PointSizeUnitsValue,
  Points,
  PostProcessParams,
  ProjectedDecal,
  pointShapeFromU32,
  pointSizeUnitsFromU32,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
  REFLECTION_PROBE_UPDATE_ONCE,
  RectAreaLight,
  ReflectionProbe,
  RenderFeatureEnvironment,
  RenderTargetEnvironment,
  type RenderTargetEnvironmentSource,
  readLightFunctionAtlasSettings,
  resolveLensEffects,
  resolveLensFlare,
  resolveVisibility,
  SceneInstance,
  ScreenSpaceReflection,
  type ScreenSpaceReflectionData,
  ShadowParticipation,
  SKYBOX_MODE_CUBEMAP,
  SkyboxBackground,
  type SkyboxMode,
  Skylight,
  SortKey,
  SpotLight,
  setLightFunctionAtlasSettings,
  Visibility,
  type VisibilityResolution,
  type VisibilitySnapshot,
  type VisibilityState,
  VisibilityStateValue,
  validateCameraColorGrading,
  validateCameraExposure,
  validateRectAreaLightData,
  visibilityStateFromU32,
} from './components/index';
export type { InstancesData } from './components/instances';
export * from './components/outline.js';
export * from './components/visibility.js';
export * from './components/volumetric-cloud-layer';
export { clothPoseWriter, fleshPoseWriter } from './deformation/feature';
export {
  EDITOR_ASSISTANCE_LIMITS,
  type EditorAssistanceAction,
  type EditorAssistanceColor,
  type EditorAssistanceDepth,
  EditorAssistanceError,
  type EditorAssistanceErrorCode,
  type EditorAssistanceOptions,
  type EditorAssistancePick,
  type EditorAssistancePickRequest,
  type EditorAssistancePrimitive,
  EditorAssistanceState,
  type EditorAssistanceVector,
  editorAssistance,
  freezeSubmittedEditorAssistanceFrame,
  pickSubmittedEditorAssistance,
  readEditorAssistance,
  type SubmittedEditorAssistanceFrame,
} from './features/editor-assistance/state';
export type {
  RenderFeature,
  RenderFeatureCompletion,
  RenderFeatureExtractContext,
  RenderFeatureExtractView,
  RenderFeatureMaterialShaderBindingContract,
  RenderFeaturePassDeclaration,
  RenderFeaturePlan,
  RenderFeaturePlanContext,
  RenderFeaturePlanView,
  RenderFeatureResourceDeclaration,
  RenderFeatureSceneSdfDescriptor,
  RenderFeatureSubmission,
  RenderFeatureTextureReference,
  RenderFeatureWork,
  RenderFeatureWorkPlan,
} from './features/plan';
export {
  isRenderFeatureTextureSource,
  type MotionBlurInvalidParamsDetail,
  type MotionBlurParams,
  MotionBlurValidationError,
  type RenderFeatureCapabilityKey,
  type RenderFeatureDiagnostics,
  type RenderFeatureFrameContext,
  type RenderFeatureGraphResourceState,
  type RenderFeatureHiddenEntityReport,
  type RenderFeatureLogicalTarget,
  type RenderFeatureMaterialShaderContract,
  type RenderFeaturePlacement,
  type RenderFeatureSamplerDescriptor,
  type RenderFeatureShaderModuleMode,
  type RenderFeatureStatus,
  type RenderFeatureTemporalStage,
  type RenderFeatureTextureDescriptor,
  type RenderFeatureTextureSource,
  type RenderFeatureViewContext,
  type RenderFeatureWorkScope,
} from './features/plan';
export { glyphTextGeometry } from './glyph-geometry';
export {
  type GpuPbrAoOptions,
  type GpuPbrBlurOptions,
  type GpuPbrCurvatureOptions,
  type GpuPbrMaterialBindings,
  type GpuPbrMaterialBindingsOptions,
  type GpuPbrParamValue,
  type GpuPbrSlopeBlurOptions,
  type GpuPbrTextureSet,
  type GpuPbrTextureSpec,
  type GpuStudioEnvironment,
  type GpuStudioEnvironmentOptions,
  type GpuStudioEnvironmentPreset,
  type GpuStudioLightCard,
  type GpuTexture2DFormat,
  type GpuTexture2DOptions,
  type GpuTexture2DResult,
  type GpuTextureAssetsLike,
  type GpuTextureGraph,
  type GpuTextureScalarFormat,
  type GpuTextureScalarOptions,
  GpuTextures,
} from './gpu-textures';
export { renderComponentsPlugin, renderHostKernelPlugin } from './plugin';
export type {
  AndroidBackendPolicy,
  DynamicGeometryPrepareInput,
  FeatureTextureObservation,
  FeatureTextureReadbackResult,
  FrameDomainObservation,
  FrameObservationRequest,
  FramePresentation,
  FramePresentationPendingReason,
  FrameReceipt,
  FrameReceiptObservation,
  InstallReceivedWorldSystems,
  ReceivedWorldSystems,
  Renderer,
  RendererEvent,
  RendererOptions,
  RendererState,
  RenderFrameInput,
  RenderInspection,
  RenderInspectionOptions,
  RenderProfile,
  RenderResult,
  RenderWorldLease,
} from './render-contract';
export { RENDER_PHASE_CATALOG } from './render-contract';
export type { RenderSceneBounds } from './resource-scope';
export {
  type PreparedPublishedMeshResidency,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  type PublishedRenderFrameInput,
  RenderPublicationError,
  type RenderPublicationIdentity,
} from './resource-scope';
export { getActiveCamera, setActiveCamera } from './systems/active-camera';
export interface SubmittedTerrainHeightRequest {
  readonly entity: number;
  readonly x: number;
  readonly z: number;
  readonly view?: string;
  readonly expectedAsset?: number;
  readonly expectedVersion?: number;
}
export async function querySubmittedTerrainHeight(
  receipt: import('./render-contract').FrameReceipt,
  req: SubmittedTerrainHeightRequest,
): Promise<
  import('@forgeax/engine-types').Result<
    number | undefined,
    import('@forgeax/engine-types').TerrainError
  >
> {
  const { getKernelTerrainHostBridge } = await import(
    '@forgeax/engine-types/internal/domain-hooks'
  );
  const bridge = getKernelTerrainHostBridge();
  if (bridge === undefined) {
    const { err } = await import('@forgeax/engine-types');
    return err({
      code: 'terrain-query-unavailable',
      expected:
        'an installed terrain render plugin (terrainRenderPlugin from @forgeax/engine-terrain/render)',
      hint: 'mount terrainRenderPlugin() before querying submitted terrain height',
      detail: { field: 'plugin' },
    });
  }
  return bridge.querySubmittedTerrainHeight(receipt, req) as Promise<
    import('@forgeax/engine-types').Result<
      number | undefined,
      import('@forgeax/engine-types').TerrainError
    >
  >;
}
export type {
  ExternalTexture,
  ExternalTextureInput,
  ExternalTextureKind,
  ExternalTextureSource,
} from './textures/external-texture';
export { CanvasTexture, isExternalTextureSource } from './textures/external-texture';
export type { VolumetricFogAuthoring } from './volume/component';
export {
  MAX_VOLUMETRIC_FOG_OWNERS,
  VolumetricFog,
  VolumetricFogSamplingValue,
  validateVolumetricFog,
} from './volume/component';
export * from './water/dynamic-input';

import {
  computeBakeDataFingerprint,
  computeResolveBakeData,
  type InternalBakeDataKey,
  type InternalBakeDataRecord,
  type InternalBakeDataResolution,
  type InternalBakeDataStaleDiagnostic,
  type InternalBakeFingerprintInput,
} from '@forgeax/engine-assets-runtime/internal';
export interface BakeDataKey extends InternalBakeDataKey {}
export interface BakeFingerprintInput extends InternalBakeFingerprintInput {}
export interface BakeDataRecord extends InternalBakeDataRecord {}
export interface BakeDataStaleDiagnostic extends InternalBakeDataStaleDiagnostic {}
export interface BakeDataResolution extends InternalBakeDataResolution {}
export const bakeFingerprint = (input: BakeFingerprintInput): string =>
  computeBakeDataFingerprint(input);
export const resolveBakeData = (
  records: readonly BakeDataRecord[],
  current: (key: BakeDataKey) => BakeFingerprintInput | undefined,
): BakeDataResolution => computeResolveBakeData(records, current);
export type {
  RenderGraphGenerationAllocationInspection,
  RenderGraphResourceAllocationInspection,
} from '@forgeax/engine-render-kernel';
export {
  type RenderTargetAuthoring,
  renderFeatureTextureSource,
  type SkyGpuPassTimingGroup,
  type SkyGpuPassTimingSummary,
  summarizeSkyGpuPassTiming,
} from '@forgeax/engine-render-kernel';
export {
  EMPTY_LIGHT_FUNCTION_ATLAS_STATS,
  LightFunctionAtlasStats,
  type LightFunctionAtlasStatsData,
  publishLightFunctionAtlasStats,
  readLightFunctionAtlasStats,
} from './components/light-function';

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { readMaterialContent, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import {
  computeMaterialSampledTextureBudget,
  type MaterialSampledTextureBudget,
  WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';

export { type MaterialSampledTextureBudget, WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE };
export function materialSampledTextureBudget(
  world: World,
  _assets: AssetRegistry,
  materialHandle: number,
  limit: number = WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE,
): MaterialSampledTextureBudget | undefined {
  const resolved = readMaterialContent(
    runtimeAssets(world.assets),
    materialHandle as AssetHandle<'material'>,
  );
  return resolved.ok
    ? computeMaterialSampledTextureBudget(
        resolved.value.passes,
        resolved.value.parameters,
        resolved.value.values,
        limit,
      )
    : undefined;
}

export {
  auditFullSceneFrameSequence,
  type ClusterLodDualViewSpec,
  EcsClusterLodFullSceneDemandDriver,
  type EcsFullSceneDemandMode,
  type EcsFullSceneDemandStepResult,
  type EcsFullSceneDemandTelemetry,
  type EcsFullSceneOverBudgetLedger,
  type EcsFullSceneStreamedInstancePlacement,
  type FullSceneSequenceAuditResult,
} from './kernel/ecs-cluster-lod-fullscene-demand';
export type {
  EcsClusterLodHandoverAndBudgetDiagnostics,
  EcsClusterLodStreamedAssetDiagnostics,
} from './kernel/ecs-cluster-lod-streaming';
