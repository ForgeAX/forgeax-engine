import { getKernelRenderGraphCompileCount } from '@forgeax/engine-render-kernel';
export function renderGraphCompileCount(): number {
  return getKernelRenderGraphCompileCount();
}
export function renderOrderedViewBindCount(): number {
  return getKernelRenderGraphCompileCount();
}
export { meshAttributeChannels } from '@forgeax/engine-geometry';
export type {
  DirectionalShadowInspection,
  DirectionalShadowInspectionError,
  DirectionalShadowProfile,
  StandardSceneDataContributorProgramFact,
} from '@forgeax/engine-render-kernel';
export {
  admitRenderTargetDescriptor,
  assertTextureMipSkip,
  bindMeshVertexStreams,
  buildRectAreaWorldFrame,
  cancelledDynamicGeometryPreparation,
  createLightResourceUnavailable,
  createRenderTargetMaterialSource,
  createRenderTargetOwner,
  createViewportHitCapture,
  DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES,
  type DynamicGeometryCandidateState,
  type DynamicGeometryContentInput,
  type DynamicGeometryErrorCode,
  type DynamicGeometryErrorDetail,
  type DynamicGeometryInspection,
  type DynamicGeometryLifecycleOptions,
  type DynamicGeometryRecordStageLane,
  definedProps,
  dynamicGeometryFailure,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
  type GpuPassTimingIntervalSummary,
  type GraphTargetCaptureReadbackValidation,
  isCanonicalStandardPbrMaterialShader,
  isMaterialSourceSnapshot,
  isObsoleteSourceViewFailure,
  isOwnedRenderFeatureProgramData,
  isReflectedTransform,
  type LightValidationError,
  type MaterialSourceReferences,
  type MaterialSourceSnapshot,
  type MeshMaterialBindingDiagnostic,
  type MeshMaterialBindingSource,
  type MeshResidencyErrorCode,
  materialAlphaMask,
  materialDepthStencil,
  materialRasterSource,
  materialSourceReferences,
  materialUsesDirectDfgLut,
  materialUsesPlanarReflection,
  ownRenderFeatureProgramData,
  PARTICLE_MESH_DEFAULTS,
  PARTICLE_MESH_GEOMETRY,
  PARTICLE_MESH_VERTEX_BUFFER,
  type PreparedGraphicsResourceLease,
  type PublishedLevelPreparation,
  RENDER_FEATURE_VERTEX_LAYOUTS,
  RenderFeatureCapabilityMissingError,
  type RenderFeatureDrawCommand,
  type RenderFeatureDrawDeclaration,
  type RenderFeatureGpuBindingsRef,
  type RenderFeatureGpuBufferDescriptor,
  type RenderFeatureGpuBufferRef,
  type RenderFeatureGpuBufferUsage,
  type RenderFeatureGpuDispatch,
  type RenderFeatureGpuProgramDescriptor,
  type RenderFeatureIndexDataDescriptor,
  type RenderFeatureIndexedDrawCommand,
  type RenderFeatureNativePlanBuilder,
  type RenderFeatureNativePlanToken,
  type RenderFeatureNativeResourceAdmission,
  type RenderFeatureNativeResourceDomain,
  type RenderFeaturePipelineDescriptor,
  RenderFeaturePreparationFailedError,
  RenderFeatureRegistrationConflictError,
  RenderFeatureStageFailedError,
  type RenderFeatureVertexDataDescriptor,
  type RenderFeatureWaterMaterialInput,
  type RenderTargetAdmissionLimits,
  RenderTargetCapabilityMissingError,
  RenderTargetDescriptorInvalidError,
  type RenderTargetMaterialSourceBinding,
  RenderTargetStateInvalidError,
  rectAreaFacesPoint,
  resolveMeshMaterialBindings,
  resolveRenderTargetMaterialSource,
  retireRenderTargetMaterialSources,
  type SourceViewPreparation,
  sameCandidateCredential,
  sameValue,
  summarizeGpuPassTimingIntervals,
  type ViewportHitCapture,
  type ViewportHitDraw,
  type ViewportHitPixel,
  type VolumeProjectorTuple,
  type VolumetricFogLightKind,
  validateGraphTargetCaptureReadback,
} from '@forgeax/engine-render-kernel';
export { renderMaterialContext } from './bridge/asset-bridge';
export { type ExtractedCloudLayer, extractStandardCloudLayer } from './cloud/extract';
export { MESH_DRAW_PARAMETER_FLOATS, validateChannelMask } from './components/index';
export {
  captureFeatureSourceAssetVersion,
  type FullscreenRenderFeatureDeclaration,
  fullscreenRenderFeatureDeclaration,
  type RenderFeatureSourceFailure,
} from './features/plan';
export {
  materialProgramSelectionsForMaterial,
  type SourceMaterialProgramDemand,
  sourceMaterialProgramDemand,
} from './material-program-selection';
export type { CameraSnapshot, MaterialDrawObservation } from './render-contract';
export {
  drawParameterComponent,
  type PublishedCanvasFrame,
  type ReceivedCanvasFrame,
  type RenderPublicationFailure,
  type RenderResourceScope,
  readDrawParameters,
  worldRenderResources,
} from './resource-scope';
export { type StreamingMaterialRejection, streamingMaterialRejection } from './streaming-material';
export {
  ACTIVE_CAMERA_KEY,
  type ActiveCamera,
  getTransparentSortConfig,
  type TransparentSortConfig,
} from './systems/active-camera';
export { isRenderTextureSourceToken, renderTextureSourceKey } from './textures/external-texture';
export type { ValidatedVolumetricFog } from './volume/component';
export type { PublishedSurfaceDynamicInput } from './water/dynamic-input-frame-source';
export {
  cameraNearPlaneCornerDistanceM,
  captureMaterialSource,
  materialProgramInputs,
  materialSourceMatchesCurrent,
  requireWaterBodyBakedSources,
  waterMaterialEntryPointReferences,
  waterProgramEntryPoints,
} from './water/material-admission';
export { WaterPublicationDependencies } from './water/publication-dependencies';
