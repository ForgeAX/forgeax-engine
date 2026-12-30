// Internal pass preparation, shadow planning, uniform packing, format-shader cache,
// and planar capture helpers for KernelStandardSceneRenderer.
import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type { LocalExposureResources } from '@forgeax/engine-shader/feature-auto-exposure';
import type { LensPostResources } from '@forgeax/engine-shader/feature-camera-post-effects';
import type { KernelTypedShadowArrayPool } from '@forgeax/engine-shader/feature-csm-shadow';
import type { MotionBlurResources } from '@forgeax/engine-shader/feature-scene-velocity';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  type BloomBlurUboBank,
  buildKernelDeferredGbufferVisibleSurfaceWgsl,
  buildPlanarExtraBindings,
  buildStandardTopologyKey,
  CONTACT_SHADOW_UBO_FLOATS,
  canMergeDirectForwardOutput,
  createBloomBlurUboBank,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
  createTransmissionMipDownsampleShader,
  EMPTY_LENS_POST_HANDLES,
  EMPTY_MOTION_BLUR_HANDLES,
  encodeDirectOutputClearColor,
  encodePlanarCaptureGeometryPass,
  FALLBACK_SCENE_DIRECT_OFFSET,
  FALLBACK_SCENE_UBO_FLOATS,
  FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS,
  FORWARD_SHADOW_PROJ_UBO_FLOATS,
  type ForwardDirectionalShadowRouteAShaders,
  type ForwardScreenDataShaders,
  type ForwardScreenShadowConfig,
  fallbackUsesPerPixelSun,
  fallbackUsesPrefilteredPerspective,
  formatClusterLodShadowCacheKey,
  forwardShadowFilter,
  getOrRegisterFallbackBiasedOrCustomShader,
  HWRT_DIR_SHADOW_UBO_FLOATS,
  hasRenderableDebugLines,
  isCameraReflected,
  isSimpleMobileView,
  type KernelCustomDeferredGbufferQueue,
  type KernelDeferredSsrShaders,
  type KernelDepthPyramidShaders,
  type KernelResourceKey,
  KernelShadowCacheController,
  type KernelStandardCameraInput,
  type KernelStandardCloudShadow,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  type KernelStandardPlanarCaptureInput,
  type KernelStandardPointShadowState,
  type KernelStandardShadowAtlasState,
  type KernelStandardSpotShadowState,
  KernelTypedShadowArrayCache,
  type KernelUniformFallbackDraw,
  kernelMat4Invert,
  type LensPostFrameHandles,
  MAX_CSM_ARRAY_LAYERS,
  type MotionBlurFrameHandles,
  needsForwardInDeferred,
  normalizeSceneScale,
  type OpaqueFogShaderCache,
  overlayFrameShaders,
  packBackgroundCubeUniform,
  packContactShadowUniform,
  packFallbackSceneUniform,
  packForwardScreenSkylightUbo,
  packHwrtDirShadowUniform,
  packStandardCascadeSplits,
  packStandardOutputV2FrameUniforms,
  packStandardViewTailUniforms,
  packViewUnprojectParams,
  planForwardPunctualShadows,
  populateFallbackLightingInto,
  recordPlanarCaptureBackground,
  recordPreviousUnjitteredViewProj,
  resolveBloomQualityLevel,
  resolveContactShadowLight,
  resolveForwardVisibility,
  resolveRenderScaledExtent,
  resolveSceneFormatShaderOverrides,
  resolveStandardOutputV2Route,
  resolveStandardSampleCount,
  resolveStandardShadowBiases,
  type ShadowCacheInspection,
  syncHostVisibleAndTemporalFrame,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
} from '@forgeax/engine-shader/kernel-frame';
import type { FrameRecorder } from '../command-stream.js';
import { gpuTextureFormatToCode, TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../handles.js';
import {
  LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
  LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
  LAYOUT_FAMILY_SCENE_4BGL,
  VIEW_UNIFORM_SLOT_STRIDE,
} from '../pso-key.js';
import { compileOrReuseRenderPathGraph } from '../render-paths/index.js';
import {
  createKernelWaterSlwTileBuffers,
  destroyKernelWaterSlwShaders,
  type KernelWaterSlwShaders,
  type KernelWaterSlwTileBuffers,
  resolveStandardDepthFormat,
} from '../render-paths/stages/targets.js';
import type {
  KernelClusterFallbackTextureMeta,
  KernelClusterLightingStats,
} from './cluster-lighting.js';
import { clusterTriangleIds } from './cluster-triangle-ids.js';
import type { KernelScreenAoShaders } from './features/gtao-feature.js';
import { activeForwardDecals, resolveDecalRoute } from './forward-decal-route.js';
import { packForwardScreenShadowUniformBuffer } from './forward-shadow-uniform-pack.js';
import {
  createStandardOutputV2ParamsBuffer,
  packTonemapOutputUbo,
  type StandardOutputV2ParamsScratch,
  type StandardOutputV2RoutePlan,
  supportsPackedSceneHdrFormat,
  TONEMAP_OUTPUT_UBO_FLOATS,
  tonemapModeToCode,
} from './output-effects.js';
import { packPlanarDepthPrefilterUbo } from './planar-prefilter-ubo.js';
import {
  resolveBackgroundPassExposure,
  resolveViewUniformExposure,
  StandardPreExposureController,
} from './pre-exposure.js';
import {
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
} from './shaders.js';
import {
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT,
  KernelViewUniform,
} from './shared-shaders.js';
import {
  resolveStandardFormatShaderSource,
  type StandardFormatShaderKind,
} from './standard-format-shaders.js';
import type { KernelStandardGraphTopology } from './standard-graph.js';
import {
  disposeStandardPassShaderCaches,
  StandardClusterLightingController,
  selectStandardFallbackDraws,
} from './standard-renderer-cluster.js';
import {
  assignCustomPassFrameFields,
  copyCloudShadowInto,
  createCloudShadowScratch,
  hasActiveFeatureName,
  hasAnyFeatureName,
  hasShadowCastingLight,
  hasTemporalNamedFeature,
  packCloudShadowInto,
  prepareStandardVsmRasterPrograms,
  resolveEffectiveHasTransparent,
  resolveHostShadowCasterCounts,
  resolveSkylightViewArgs,
  unavailableVsmPlan,
} from './standard-renderer-helpers.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
import {
  CachedDepthTextureSlot,
  computeShadowAtlasLayout,
  copyPrevShadowStateForPlanar,
  DEBUG_LINES_LAYOUT,
  DEFAULT_GROUND,
  DEFAULT_SKY,
  MAX_SHADOW_SLOTS,
  resolveSupportsDepth32FloatStencil8,
  resolveSupportsRg11b10ufloatRenderable,
  resolveTopologyCsmArrayLayers,
  type ShadowAtlasLayout,
  scanStandardMaterialFlags,
  writeUnjitteredViewUniformSlice,
} from './standard-renderer-resources.js';
import {
  computeStandardShadowSlots,
  type StandardShadowSlotPlan,
  type StandardShadowSlotScratch,
} from './standard-renderer-shadow-slots.js';
import {
  buildStandardTopologyMemoInput,
  buildStandardTopologyMemoSignature,
  canUseStandardGeneralOcclusion,
  hasCubemapOnlyForwardIbl,
  isStandardContactShadowDisallowed,
  resolveStandardTopologyForwardRouteInput,
  resolveStandardTopologyStability,
  resolveStandardVisibilityTopologyOverlay,
  StandardTopologyMemoizer,
} from './standard-topology-memo.js';

const VIEW_UBO_BYTES = VIEW_UNIFORM_SLOT_STRIDE;
const SHADOW_VIEW_UBO_BYTES = 224;

function createUboByteView(data: Float32Array): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
export { needsForwardInDeferred };

export type PreparedStandardFrameGraph = Extract<
  ReturnType<StandardRendererPasses['prepareFrameGraph']>,
  { ok: true }
>['value'];

export { prepareStandardVsmRasterPrograms, unavailableVsmPlan };

const EMPTY_SPOT_SHADOWS: readonly KernelStandardSpotShadowState[] = Object.freeze([]);
const EMPTY_POINT_SHADOWS: readonly KernelStandardPointShadowState[] = Object.freeze([]);
const EMPTY_SPOT_SHADOW_SLOTS: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']> =
  Object.freeze([]);
const EMPTY_CUSTOM_DRAWS: NonNullable<KernelStandardFrameInput['customOpaqueDraws']> =
  Object.freeze([]);
const NO_DIRECT_OUTPUT_ENCODING = Object.freeze({
  modePlusOne: 0,
  encodeSrgb: false,
  exposure: 1.0,
});

function hasLightGridFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.requiresLightGridTexture?.()) return true;
  }
  return false;
}

// 0-argument class keeps all 235 frame fields in V8 fast in-object storage (~1.9 KiB)
// instead of spilling a 229-property object literal into DictionaryProperties (~12.5 KiB),
// while returning a fresh independent instance per recording (safe for in-flight views
// and `lastFrame === frame` identity checks).
class PipelineFramePayload implements PipelineFrameScratch {
  width = 0;
  height = 0;
  camera!: KernelStandardPipelineFrame['camera'];
  skybox: KernelStandardPipelineFrame['skybox'] = undefined;
  fog: KernelStandardPipelineFrame['fog'] = undefined;
  clearColor!: KernelStandardPipelineFrame['clearColor'];
  clearColorOp: KernelStandardPipelineFrame['clearColorOp'] = 'clear';
  clearDepthOp: KernelStandardPipelineFrame['clearDepthOp'] = 'clear';
  viewUniformOffset = 0;
  viewUniformLength = 0;
  unjitteredViewUniformOffset: KernelStandardPipelineFrame['unjitteredViewUniformOffset'] =
    undefined;
  unjitteredViewUniformLength: KernelStandardPipelineFrame['unjitteredViewUniformLength'] =
    undefined;
  mainCullId!: CullId;
  shadowCullIds!: readonly CullId[];
  cascadeCount = 1;
  shadowMapSize = 1024;
  shadowAtlasCols = 1;
  shadowAtlasRows = 1;
  shadowTileDim = 1024;
  dirCascadeCount = 0;
  pointShadows: readonly KernelStandardPointShadowState[] = EMPTY_POINT_SHADOWS;
  spotShadowSlots: KernelStandardPipelineFrame['spotShadowSlots'] = EMPTY_SPOT_SHADOW_SLOTS;
  hasShadowLight = false;
  renderShadowPass = false;
  shadowDirtySlotMask = 0;
  shadowStaticDirtySlotMask = 0;
  shadowUseStaticLayer = false;
  shadowClearFullAtlas = false;
  shadowClearFullStaticAtlas = false;
  cachedShadowTextureId: TextureId | undefined = undefined;
  cachedStaticShadowTextureId: TextureId | undefined = undefined;
  cachedPrimaryShadowTextureId: TextureId | undefined = undefined;
  cachedPrimaryShadowDummyTextureId: TextureId | undefined = undefined;
  cachedOpaqueDepthTextureId: TextureId | undefined = undefined;
  cachedOpaqueColorTextureId: TextureId | undefined = undefined;
  deferredSceneDataTextureId: TextureId | undefined = undefined;
  cachedSceneDepthTextureId: TextureId | undefined = undefined;
  deferredVisibleSurfaceTextureId: TextureId | undefined = undefined;
  barrelDistortionTextureId: TextureId | undefined = undefined;
  temporalActive = false;
  temporalFrameIndex = 0;
  backgroundTextureId: KernelStandardPipelineFrame['backgroundTextureId'] = undefined;
  backgroundUboBytes!: Uint8Array;
  backgroundCubeTextureId: KernelStandardPipelineFrame['backgroundCubeTextureId'] = undefined;
  backgroundCubeUboBytes!: Uint8Array;
  envCubeTextureId: KernelStandardPipelineFrame['envCubeTextureId'] = undefined;
  envCubeSource: KernelStandardPipelineFrame['envCubeSource'] = undefined;
  envCubeTint: KernelStandardPipelineFrame['envCubeTint'] = undefined;
  envCubeIntensity: KernelStandardPipelineFrame['envCubeIntensity'] = undefined;
  envCubeMipCount: KernelStandardPipelineFrame['envCubeMipCount'] = undefined;
  envCubePrefiltered: KernelStandardPipelineFrame['envCubePrefiltered'] = undefined;
  envCubeYInverted: KernelStandardPipelineFrame['envCubeYInverted'] = undefined;
  envCubeRotation: KernelStandardPipelineFrame['envCubeRotation'] = undefined;
  envPrefilter2dTextureId: KernelStandardPipelineFrame['envPrefilter2dTextureId'] = undefined;
  envSkySh: KernelStandardPipelineFrame['envSkySh'] = undefined;
  atmosphereAerial: KernelStandardPipelineFrame['atmosphereAerial'] = undefined;
  volumetricFogMaxDist: KernelStandardPipelineFrame['volumetricFogMaxDist'] = undefined;
  skipScene4BglDraw = false;
  hasTexturedMaterial = false;
  deferredAoConfig: KernelStandardPipelineFrame['deferredAoConfig'] = undefined;
  forwardAoConfig: KernelStandardPipelineFrame['forwardAoConfig'] = undefined;
  deferredSsrConfig: KernelStandardPipelineFrame['deferredSsrConfig'] = undefined;
  compositeOnly = false;
  geometryLane: KernelStandardPipelineFrame['geometryLane'] = undefined;
  encodeDirectRowIndirectDraws: KernelStandardPipelineFrame['encodeDirectRowIndirectDraws'] =
    undefined;
  occlusionCandidates = false;
  occlusionIndirect: KernelStandardPipelineFrame['occlusionIndirect'] = undefined;
  stencilRef: KernelStandardPipelineFrame['stencilRef'] = undefined;
  sampleCount: 1 | 4 = 1;
  hasTransparent = false;
  visibleTranslucencyCounts: KernelStandardPipelineFrame['visibleTranslucencyCounts'] = undefined;
  skinnedObjectCount = 0;
  supportsScene4Bgl = false;
  postSampler!: KernelStandardPipelineFrame['postSampler'];
  defaultMaterialSampler!: KernelStandardPipelineFrame['defaultMaterialSampler'];
  defaultShadowSampler!: KernelStandardPipelineFrame['defaultShadowSampler'];
  overrideShaderId!: KernelStandardPipelineFrame['overrideShaderId'];
  customOpaqueDraws!: KernelStandardPipelineFrame['customOpaqueDraws'];
  customTransparentDraws!: KernelStandardPipelineFrame['customTransparentDraws'];
  customShadowDraws!: KernelStandardPipelineFrame['customShadowDraws'];
  resolveShaderForPass: KernelStandardPipelineFrame['resolveShaderForPass'] = undefined;
  customShadowQueues!: KernelStandardPipelineFrame['customShadowQueues'];
  forwardScreenShadow: KernelStandardPipelineFrame['forwardScreenShadow'] = undefined;
  forwardShadowProjUboBytes!: Uint8Array;
  forwardShadowSpotVps!: KernelStandardPipelineFrame['forwardShadowSpotVps'];
  forwardShadowCameraReflected = false;
  getForwardShadowPunctualShader!: KernelStandardPipelineFrame['getForwardShadowPunctualShader'];
  getTransmissionMipDownsampleShader!: KernelStandardPipelineFrame['getTransmissionMipDownsampleShader'];
  customDeferredGbufferQueues!: KernelStandardPipelineFrame['customDeferredGbufferQueues'];
  customScreenShadowQueues!: KernelStandardPipelineFrame['customScreenShadowQueues'];
  customGBufferQueues!: KernelStandardPipelineFrame['customGBufferQueues'];
  customCardCaptureQueues!: KernelStandardPipelineFrame['customCardCaptureQueues'];
  customHitEvalMaterials!: KernelStandardPipelineFrame['customHitEvalMaterials'];
  waterSlwDynamicGiPrepassShaderKey: KernelResourceKey | undefined = undefined;
  waterSlwDynamicGiPrepassShaderId: ShaderProgramId | undefined = undefined;
  dynamicGiOpaqueIndirectActive = false;
  shaders!: KernelStandardPipelineFrame['shaders'];
  defaultWhiteTexture!: TextureId;
  defaultFlatNormalTexture!: TextureId;
  defaultShadowTexture!: TextureId;
  defaultEnvCubeTexture!: TextureId;
  sceneLightModifiers: KernelStandardPipelineFrame['sceneLightModifiers'] = undefined;
  sceneLightFunctionAtlas: KernelStandardPipelineFrame['sceneLightFunctionAtlas'] = undefined;
  cloudShadow: KernelStandardPipelineFrame['cloudShadow'] = undefined;
  hasContactShadow = false;
  hasShadowClipping = false;
  hasMaterialClipping = false;
  hasAlphaHash = false;
  hasLodFade = false;
  hasAlphaToCoverage = false;
  seededDepth = false;
  seededMaskedPrepass = false;
  contactShadowUboBytes!: Uint8Array;
  hwrtDirShadowUboBytes!: Uint8Array;
  colorLutTextureId: TextureId = 0 as TextureId;
  fallbackSceneUboBytes!: Uint8Array;
  fallbackSkinTexId: DynamicTextureId | undefined = undefined;
  fallbackSkinOffsets!: number[];
  fallbackClusterTexId: DynamicTextureId | undefined = undefined;
  volumeLightGrid: KernelStandardPipelineFrame['volumeLightGrid'] = undefined;
  ssrHistoryReadId: TextureId | 0 = 0;
  ssrHistoryWriteId: TextureId | 0 = 0;
  uiOverlayTexId: DynamicTextureId | undefined = undefined;
  uiOverlayActive = false;
  debugLineBuffer: BufferId | undefined = undefined;
  debugLineVertexCount = 0;
  readbackTicketId: KernelStandardPipelineFrame['readbackTicketId'] = undefined;
  hdrReadbackTicketId: KernelStandardPipelineFrame['hdrReadbackTicketId'] = undefined;
  ldrReadbackTicketId: KernelStandardPipelineFrame['ldrReadbackTicketId'] = undefined;
  visibleSurfaceReadbackTicketId: KernelStandardPipelineFrame['visibleSurfaceReadbackTicketId'] =
    undefined;
  clusterLodPlans!: KernelStandardPipelineFrame['clusterLodPlans'];
  clusterLodMainPlan: KernelStandardPipelineFrame['clusterLodMainPlan'] = undefined;
  clusterLodShadowPlans!: KernelStandardPipelineFrame['clusterLodShadowPlans'];
  clusterLodDebugActive = false;
  geometryRoutingPlan: KernelStandardPipelineFrame['geometryRoutingPlan'] = undefined;
  geometryRoutingReadbackTicketId: KernelStandardPipelineFrame['geometryRoutingReadbackTicketId'] =
    undefined;
  visibilityBufferPlan: KernelStandardPipelineFrame['visibilityBufferPlan'] = undefined;
  virtualShadowMapPlan: KernelStandardPipelineFrame['virtualShadowMapPlan'] = undefined;
  visibilityHitReadbackTicketId: KernelStandardPipelineFrame['visibilityHitReadbackTicketId'] =
    undefined;
  visibilityMaskReadbackTicketId: KernelStandardPipelineFrame['visibilityMaskReadbackTicketId'] =
    undefined;
  visibilityGbufferReadbackTickets: KernelStandardPipelineFrame['visibilityGbufferReadbackTickets'] =
    undefined;
  snapshotCopies: KernelStandardPipelineFrame['snapshotCopies'] = undefined;
  extraReadbacks: KernelStandardPipelineFrame['extraReadbacks'] = undefined;
  outputTextureId: TextureOrTempId | undefined = undefined;
  outputTextureIds!: readonly TextureOrTempId[];
  outputColorLayer = 0;
  outputColorMipLevel = 0;
  outputDepthTextureId: KernelStandardPipelineFrame['outputDepthTextureId'] = undefined;
  fallbackDraws!: readonly KernelUniformFallbackDraw[];
  fallbackLightDir!: KernelStandardPipelineFrame['fallbackLightDir'];
  fallbackLightColorIntensity!: KernelStandardPipelineFrame['fallbackLightColorIntensity'];
  fallbackAmbient!: KernelStandardPipelineFrame['fallbackAmbient'];
  fallbackFog0!: KernelStandardPipelineFrame['fallbackFog0'];
  fallbackFog1!: KernelStandardPipelineFrame['fallbackFog1'];
  cascadeVps!: readonly Float32Array[];
  cascadeViewUboBytes!: readonly Uint8Array[];
  skyboxUboBytes!: Uint8Array;
  aoUboBytes!: Uint8Array;
  bloomUboBytes!: Uint8Array;
  bloomBlurUboBytes!: readonly Uint8Array[];
  bloomBlurHorizUboBytes!: readonly Uint8Array[];
  bloomBlurVertUboBytes!: readonly Uint8Array[];
  bloomFormat!: GPUTextureFormat;
  tonemapUboBytes!: Uint8Array;
  fxaaUboBytes!: Uint8Array;
  lensPost!: LensPostFrameHandles;
  localExposure: KernelStandardPipelineFrame['localExposure'] = undefined;
  motionBlur!: MotionBlurFrameHandles;
  shadowBindSet: KernelStandardPipelineFrame['shadowBindSet'] = 0;
  lights!: KernelStandardPipelineFrame['lights'];
  skylight: KernelStandardPipelineFrame['skylight'] = undefined;
  gbufferNormalMode: KernelStandardPipelineFrame['gbufferNormalMode'] = undefined;
  renderScale: KernelStandardPipelineFrame['renderScale'] = undefined;
  fixedSceneScale: KernelStandardPipelineFrame['fixedSceneScale'] = undefined;
  deltaSeconds: KernelStandardPipelineFrame['deltaSeconds'] = undefined;
  elapsedSeconds: KernelStandardPipelineFrame['elapsedSeconds'] = undefined;
  userData: KernelStandardPipelineFrame['userData'] = undefined;
  recorder!: FrameRecorder;
  csmShadowTextureId: TextureId | undefined = undefined;
  spotShadowTextureId: TextureId | undefined = undefined;
  pointShadowTextureId: TextureId | undefined = undefined;
  csmArrayLayers = 0;
  spotArrayLayers = 0;
  pointCubeArrayLayers = 0;
  csmShadowTileDim = 0;
  spotShadowTileDim = 0;
  pointShadowTileDim = 0;
  csmDirtyLayerMask = 0;
  spotDirtyLayerMask = 0;
  pointDirtyLayerMask = 0;
  csmShadowVps!: readonly Float32Array[];
  spotShadowVps!: readonly Float32Array[];
  pointShadowVps!: readonly Float32Array[];
  csmShadowViewUboBytes!: readonly Uint8Array[];
  spotShadowViewUboBytes!: readonly Uint8Array[];
  pointShadowViewUboBytes!: readonly Uint8Array[];
  csmShadowCullIds!: readonly CullId[];
  spotShadowCullIds!: readonly CullId[];
  pointShadowCullIds!: readonly CullId[];
  cascadeSplits!: Float32Array;
  defaultSpotShadowTextureId!: TextureId;
  ltcLambertTextureId!: TextureId;
  ltcGgxTextureId!: TextureId;
  planarReflectionTextureId: TextureId | 0 = 0;
  planarReflectionUniformBufferId: BufferId | 0 = 0;
  defaultPlanarReflectionTextureId!: TextureId;
  defaultPlanarReflectionUniformBufferId!: BufferId;
  neutralAutoExposureCandidateBuf!: BufferId;
  r16floatRenderable = false;
  rg16floatRenderable = false;
  rgba16floatRenderable = false;
  float16Filterable = false;
  supportsCubeArrayDepth = false;
  supportsStorageTexture = false;
  forwardScreenRoute: KernelStandardPipelineFrame['forwardScreenRoute'] = 'none';
  externalOpaqueFog = false;
  unfoggedOpaque = false;
  surfaceMipBias = 0;
  bloomPrefilterUboBytes!: Uint8Array;
  bloomQuality: KernelStandardPipelineFrame['bloomQuality'] = undefined;
  standardOutputV2GradeUboBytes!: Uint8Array;
  standardOutputV2EncodeUboBytes!: Uint8Array;
  standardOutputV2FinalUboBytes!: Uint8Array;
  hasRectAreaLights = false;
  getFilmicLut: KernelStandardPipelineFrame['getFilmicLut'] = undefined;
  getForwardDfgLut: KernelStandardPipelineFrame['getForwardDfgLut'] = undefined;
  getStandardOutputV2Shader: KernelStandardPipelineFrame['getStandardOutputV2Shader'] = undefined;
  getPresentBlitMsaaShader: KernelStandardPipelineFrame['getPresentBlitMsaaShader'] = undefined;
  getDeferredGbufferOpaqueShader: KernelStandardPipelineFrame['getDeferredGbufferOpaqueShader'] =
    undefined;
  getBloomDownsampleComputeShader: KernelStandardPipelineFrame['getBloomDownsampleComputeShader'] =
    undefined;
  getUniformPbrShader: KernelStandardPipelineFrame['getUniformPbrShader'] = undefined;
  getUniformPbrOitShader: KernelStandardPipelineFrame['getUniformPbrOitShader'] = undefined;
  getFallbackBiasedShader: KernelStandardPipelineFrame['getFallbackBiasedShader'] = undefined;
  oitEnabled = false;
  oitFallbackDraws: KernelStandardPipelineFrame['oitFallbackDraws'] = undefined;
  sortedTransparentFallbackDraws: KernelStandardPipelineFrame['sortedTransparentFallbackDraws'] =
    undefined;
  waterUnderwater = false;
  independentSkinDepth = false;
  preExposure = 1;
  oneOverPreExposure = 1;
  prevPreExposure = 1;
  prevSceneColorPreExposureCorrection = 1;
}

type PipelineFrameScratch = {
  -readonly [Key in keyof KernelStandardPipelineFrame]: KernelStandardPipelineFrame[Key];
};

type DeferredVisibleSurfaceShaderSet = {
  readonly rigid: ShaderProgramId;
  readonly rigidUntextured: ShaderProgramId;
  readonly skinned: ShaderProgramId;
  readonly skinnedUntextured: ShaderProgramId;
  readonly rigidOpaque: ShaderProgramId;
  readonly rigidUntexturedOpaque: ShaderProgramId;
  readonly skinnedOpaque: ShaderProgramId;
  readonly skinnedUntexturedOpaque: ShaderProgramId;
};

export function resolveEffectiveGbufferNormalMode(
  topology: Pick<KernelStandardGraphTopology, 'compactGbuffer'>,
  requested: KernelStandardFrameInput['gbufferNormalMode'],
): KernelStandardFrameInput['gbufferNormalMode'] {
  return topology.compactGbuffer === true && requested === 'view' ? 'view-packed' : requested;
}

export function resolveCompactViewInput(
  topology: Pick<KernelStandardGraphTopology, 'compactGbuffer' | 'compactGbufferChannels'>,
  input: Omit<KernelStandardFrameInput, 'objects'>,
): Omit<KernelStandardFrameInput, 'objects'> {
  const effectiveCompact = topology.compactGbuffer === true;
  const effectiveCompactChannels = topology.compactGbufferChannels === true;
  const effectiveNormalMode = resolveEffectiveGbufferNormalMode(topology, input.gbufferNormalMode);
  if (
    effectiveCompact === (input.compactGbuffer === true) &&
    effectiveCompactChannels === (input.compactGbufferChannels === true) &&
    effectiveNormalMode === input.gbufferNormalMode
  ) {
    return input;
  }
  return {
    ...input,
    compactGbuffer: effectiveCompact,
    compactGbufferChannels: effectiveCompactChannels,
    gbufferNormalMode: effectiveNormalMode,
  };
}

function resolveDirectBackgroundFlags(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directModePlusOne: number,
): number {
  if (directModePlusOne <= 0) return 0;
  const gamutBit = (input.camera.outputColorSpace ?? 'srgb') === 'display-p3' ? 1 : 0;
  const ditherBit = (input.outputDither ?? input.camera.outputDither) === false ? 0 : 2;
  return gamutBit | ditherBit;
}

function emptyShadowFrameSetup(shadowMapSize: number) {
  return {
    shadowLightIdx: -1,
    dirCascadeCount: 0,
    csmSlotCount: 0,
    hasShadowLight: false,
    cascadeCount: 1,
    atlas: computeShadowAtlasLayout(1, false, shadowMapSize),
    spotShadows: EMPTY_SPOT_SHADOWS,
    pointShadows: EMPTY_POINT_SHADOWS,
    spotShadowSlots: EMPTY_SPOT_SHADOW_SLOTS,
    cachedShadowTextureId: undefined as TextureId | undefined,
    csmShadowTextureId: undefined as TextureId | undefined,
    spotShadowTextureId: undefined as TextureId | undefined,
    pointShadowTextureId: undefined as TextureId | undefined,
    csmArrayLayers: 0,
    spotArrayLayers: 0,
    pointCubeArrayLayers: 0,
    csmTileDim: 0,
    spotTileDim: 0,
    pointTileDim: 0,
    csmDirtyLayerMask: 0,
    spotDirtyLayerMask: 0,
    pointDirtyLayerMask: 0,
    cachedStaticShadowTextureId: undefined as TextureId | undefined,
    cachedPrimaryShadowTextureId: undefined as TextureId | undefined,
    cachedPrimaryShadowDummyTextureId: undefined as TextureId | undefined,
    primaryShadowTileDim: 0,
    renderShadowPass: false,
    shadowDirtySlotMask: 0,
    shadowStaticDirtySlotMask: 0,
    shadowUseStaticLayer: false,
    shadowClearFullAtlas: false,
    shadowClearFullStaticAtlas: false,
  };
}

type ShadowFrameSetup = Readonly<ReturnType<typeof emptyShadowFrameSetup>>;

export class StandardRendererPasses {
  private readonly host: StandardRendererPassHost;
  private readonly preExposureController = new StandardPreExposureController();
  private temporalFrameCounter = 0;
  private lastShadowClippingSig = '';
  private cachedMatFlagsRev = -1;
  private cachedHasTexturedMat = false;
  private cachedHasMaskedMat = false;
  private cachedHasCustomMaskedMat = false;
  private cachedHasForwardOnlyDeferredMat = false;
  private cachedHasDeferredGbufferMat = false;
  private cachedHasUncoveredForwardScreenShadowMat = false;
  private cachedSupportsSceneSunReceiver = false;
  private cachedHasFullDeferredContextYMat = false;
  private readonly topologyMemo = new StandardTopologyMemoizer();
  private lastCloudShadow: KernelStandardCloudShadow | undefined;
  private readonly lastCloudShadowScratch = createCloudShadowScratch();
  private readonly savedViewProjScratch = new Float32Array(16);
  private readonly fallbackLightDirScratch: [number, number, number] = [-0.5, -1, -0.3];
  private readonly fallbackLightColorIntensityScratch: [number, number, number, number] = [
    1, 1, 1, 2.5,
  ];
  private cachedFrameShadersBase: KernelStandardPipelineFrame['shaders'] | undefined;
  private cachedFrameShadersFlags = -1;
  private cachedFrameShadersSceneFmt: GPUTextureFormat | undefined;
  private cachedFrameShadersResult: KernelStandardPipelineFrame['shaders'] | undefined;
  private readonly fallbackAmbientScratch: [number, number, number, number] = [
    0.2, 0.22, 0.25, 0.35,
  ];
  private readonly fallbackFog0Scratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly fallbackFog1Scratch: [number, number, number, number] = [0.02, 0, 10, 100];
  private readonly emptyCustomShadowDraws: KernelStandardPipelineFrame['customShadowDraws'] = [];
  private readonly boundGetFallbackBiasedShader = (
    draw: KernelUniformFallbackDraw,
    flags: number,
    routeB = false,
    filter?: number,
  ): ShaderProgramId =>
    getOrRegisterFallbackBiasedOrCustomShader(
      this.formatMatchedShaders,
      this.host,
      draw,
      flags,
      routeB,
      filter,
    );
  private readonly forwardShadowPunctualShaders = new Map<string, ShaderProgramId>();
  private deferredVisibleSurfaceShaders: DeferredVisibleSurfaceShaderSet | undefined;
  private deferredVisibleSurfaceSssShaders: DeferredVisibleSurfaceShaderSet | undefined;
  private readonly forwardShadowProjUboF32 = new Float32Array(FORWARD_SHADOW_PROJ_UBO_FLOATS);
  private readonly forwardShadowProjUboBytes = new Uint8Array(this.forwardShadowProjUboF32.buffer);
  private readonly forwardScreenSkylightF32 = new Float32Array(FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS);
  private readonly forwardScreenSkylightU32 = new Uint32Array(this.forwardScreenSkylightF32.buffer);
  private readonly forwardScreenSkylightBytes = new Uint8Array(
    this.forwardScreenSkylightF32.buffer,
  );
  private readonly forwardShadowSpotVols: Float32Array[] = Array.from(
    { length: 4 },
    () => new Float32Array(16),
  );
  private readonly forwardShadowInvProjScratch = new Float32Array(16);
  private readonly forwardShadowTmpMat = new Float32Array(16);
  private lastForwardScreenShadowConfig: ForwardScreenShadowConfig | undefined;
  private lastForwardScreenShadowFallbackReason:
    | 'channel-overflow'
    | 'coverage'
    | 'shadow-family'
    | 'no-shadow-lights'
    | undefined;
  private readonly formatMatchedShaders = new Map<string, ShaderProgramId>();
  readonly visibleFallbackDraws: KernelUniformFallbackDraw[] = [];
  readonly transparentFallbackDraws: KernelUniformFallbackDraw[] = [];
  private typedShadowPool: KernelTypedShadowArrayPool | undefined;
  private getOrCreateTypedShadowPool(): KernelTypedShadowArrayPool | undefined {
    if (this.typedShadowPool !== undefined) return this.typedShadowPool;
    const pool = this.host.slots?.get('csm-shadow')?.createTypedShadowArrayPool();
    this.typedShadowPool = pool;
    return pool;
  }
  readonly typedShadowCache = new KernelTypedShadowArrayCache();
  private readonly labeledSceneDepth = new CachedDepthTextureSlot();
  private readonly labeledVisibleSurface = new CachedDepthTextureSlot();
  private readonly labeledBarrelDistortion = new CachedDepthTextureSlot();
  readonly shadowCache = new KernelShadowCacheController();
  private shadowAtlasRenderedOnce = false;
  private lastClusterLodShadowKey = '';
  private lastCsmTileDim = 0;
  private planarReflectionTexId: TextureId | 0 = 0;
  private planarReflectionBufId: BufferId | 0 = 0;
  private readonly lastShadowCascadeSplits = new Float32Array(4);
  readonly cascadeLayerMasks = new Uint32Array(MAX_SHADOW_SLOTS).fill(0xffff_ffff);

  // Persistent zero-alloc UBO scratch views
  private readonly viewUniform = new KernelViewUniform(VIEW_UBO_BYTES);
  private readonly viewCascadeSplits = this.viewUniform.f32.subarray(80, 84);
  private readonly planarViewUniform = new KernelViewUniform(VIEW_UBO_BYTES);
  private readonly prevPlanarShadowVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  private readonly prevPlanarShadowSplits = new Float32Array(4);
  private readonly planarSkyboxUboF32 = new Float32Array(28);
  private readonly planarSkyboxUboBytes: Uint8Array;
  private readonly planarDepthPrefilterUboF32 = new Float32Array(28);
  private readonly planarDepthPrefilterUboBytes = new Uint8Array(
    this.planarDepthPrefilterUboF32.buffer,
  );
  private readonly planarBackgroundCubeUboF32 = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
  private readonly planarBackgroundCubeUboBytes: Uint8Array;
  readonly cascadeVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  readonly cascadeCullVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  readonly cascadeCamPositions: readonly [number, number, number][] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => [0, 10, 0] as [number, number, number],
  );
  private readonly cascadeViewUboF32: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
  );
  private readonly cascadeViewUboBytes: readonly Uint8Array[];
  private readonly csmVpsOut: Float32Array[] = [];
  private readonly spotVpsOut: Float32Array[] = [];
  private readonly pointVpsOut: Float32Array[] = [];
  private readonly csmUbosOut: Uint8Array[] = [];
  private readonly spotUbosOut: Uint8Array[] = [];
  private readonly pointUbosOut: Uint8Array[] = [];
  private readonly csmCullsOut: CullId[] = [];
  private readonly spotCullsOut: CullId[] = [];
  private readonly pointCullsOut: CullId[] = [];
  private readonly shadowViewScratch = new Float32Array(16);
  private readonly shadowOrthoScratch = new Float32Array(16);
  private readonly csmRetained = createCsmRetainedState();
  private readonly csmScratch = createTexelSnappedCsmScratch();
  private readonly invViewProjScratch = new Float32Array(16);
  private readonly skyboxUboF32 = new Float32Array(32);
  private readonly skyboxUboBytes: Uint8Array;
  private readonly backgroundUboF32 = new Float32Array(8);
  private readonly backgroundUboBytes: Uint8Array;
  private readonly backgroundCubeUboF32 = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
  private readonly backgroundCubeUboBytes: Uint8Array;
  private readonly aoUboF32 = new Float32Array(20);
  private readonly aoUboBytes: Uint8Array;
  private depthPyramidShaders: KernelDepthPyramidShaders | undefined;
  private deferredSsrShaders: KernelDeferredSsrShaders | undefined;
  private waterSlwShaders: KernelWaterSlwShaders | undefined;
  private waterSlwBuffers: KernelWaterSlwTileBuffers | undefined;
  private warnedMissingWaterSlwPlugin = false;
  private readonly getSlwDeferredQueues: () => readonly KernelCustomDeferredGbufferQueue[] =
    () => [];
  private screenAoShaders: KernelScreenAoShaders | undefined;
  private forwardRouteAShaders: ForwardDirectionalShadowRouteAShaders | undefined;
  private forwardRouteBShaders: ForwardScreenDataShaders | undefined;
  private opaqueFogShaders: OpaqueFogShaderCache | undefined;
  private lastGtaoHistoryFrames = 0;
  private readonly bloomUboF32 = new Float32Array(4);
  private readonly bloomUboBytes: Uint8Array;
  private readonly bloomPrefilterUboF32 = new Float32Array(8);
  private readonly bloomPrefilterUboBytes: Uint8Array;
  private readonly bloomBlurBank: BloomBlurUboBank = createBloomBlurUboBank();
  private readonly tonemapUboF32 = new Float32Array(TONEMAP_OUTPUT_UBO_FLOATS);
  private readonly tonemapUboBytes: Uint8Array;
  private readonly v2GradeScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly v2EncodeScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly v2FinalScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly fxaaUboF32 = new Float32Array(4);
  private readonly fxaaUboBytes: Uint8Array;
  private lensPost: LensPostResources | undefined;
  private activeLensPost: LensPostFrameHandles = EMPTY_LENS_POST_HANDLES;
  private localResources: LocalExposureResources | undefined;
  get localExposureStatus() {
    return this.localResources?.status ?? 'off';
  }
  private motionBlur: MotionBlurResources | undefined;
  private motionBlurVelocityViewProvider: (() => Uint8Array | undefined) | undefined;
  private activeMotionBlur: MotionBlurFrameHandles = EMPTY_MOTION_BLUR_HANDLES;
  private readonly fallbackSceneUboF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
  private fallbackSceneUboU32: Uint32Array | undefined;
  private readonly fallbackSceneUboBytes: Uint8Array;
  private readonly contactShadowUboF32 = new Float32Array(CONTACT_SHADOW_UBO_FLOATS);
  private readonly contactShadowUboBytes: Uint8Array;
  private readonly hwrtDirShadowUboF32 = new Float32Array(HWRT_DIR_SHADOW_UBO_FLOATS);
  private readonly hwrtDirShadowUboBytes: Uint8Array;
  private fallbackSkinTexId: DynamicTextureId | undefined;
  private readonly fallbackSkinOffsets: number[] = [];
  private readonly forwardSsrPrevViewProj = new Float32Array(16);
  private forwardSsrLastHistoryVersion = 0;
  private forwardSsrWasEnabled = false;
  private forwardSsrLastReadId: TextureId | 0 = 0;
  private forwardSsrLastWriteId: TextureId | 0 = 0;
  private forwardSsrActiveThisFrame = false;
  private forwardSsaoActiveThisFrame = false;
  private prevSubmittedElapsedSeconds = 0;
  private hasSubmittedElapsedSeconds = false;
  private lastSubmittedViewKey = '';
  private lastSubmittedHistoryVersion = -1;
  private lastSubmittedWidth = 0;
  private lastSubmittedHeight = 0;
  private pendingSubmittedElapsedSeconds = 0;
  private pendingSubmittedViewKey = '';
  private pendingSubmittedHistoryVersion = -1;
  private pendingSubmittedWidth = 0;
  private pendingSubmittedHeight = 0;
  private pendingSubmittedTimeReady = false;
  private readonly clusterController: StandardClusterLightingController;
  private readonly shadowSlotScratch: StandardShadowSlotScratch;

  constructor(
    host: StandardRendererPassHost,
    getSlwDeferredQueues?: () => readonly KernelCustomDeferredGbufferQueue[],
  ) {
    this.host = host;
    if (getSlwDeferredQueues !== undefined) this.getSlwDeferredQueues = getSlwDeferredQueues;
    this.clusterController = new StandardClusterLightingController(host);
    this.shadowSlotScratch = {
      host,
      cascadeVps: this.cascadeVps,
      cascadeCullVps: this.cascadeCullVps,
      cascadeCamPositions: this.cascadeCamPositions,
      cascadeLayerMasks: this.cascadeLayerMasks,
      cascadeViewUboF32: this.cascadeViewUboF32,
      csmRetained: this.csmRetained,
      csmScratch: this.csmScratch,
      invViewProjScratch: this.invViewProjScratch,
      shadowViewScratch: this.shadowViewScratch,
      shadowOrthoScratch: this.shadowOrthoScratch,
    };
    host.slots?.onSlotRegistered('bloom', () => {
      this.lensPost ??= host.slots
        ?.get('bloom')
        ?.createLensPostResources?.(host.assets, host.hdrFormat);
    });
    host.slots?.onSlotRegistered('motion-blur', () => {
      this.motionBlur ??= host.slots
        ?.get('motion-blur')
        ?.createResources?.(host.assets, host.hdrFormat, {
          supportsCompute: host.supportsCompute,
          supportsStorageTexture: host.supportsStorageTexture,
          rg16floatRenderable: host.rg16floatRenderable,
        });
      if (this.motionBlurVelocityViewProvider !== undefined) {
        this.motionBlur?.setVelocityViewProvider(this.motionBlurVelocityViewProvider);
      }
    });

    this.cascadeViewUboBytes = this.cascadeViewUboF32.map(createUboByteView);
    this.skyboxUboBytes = createUboByteView(this.skyboxUboF32);
    this.planarSkyboxUboBytes = createUboByteView(this.planarSkyboxUboF32);
    this.planarBackgroundCubeUboBytes = createUboByteView(this.planarBackgroundCubeUboF32);
    this.backgroundUboF32[0] = 1.0;
    this.backgroundUboBytes = createUboByteView(this.backgroundUboF32);
    this.backgroundCubeUboBytes = createUboByteView(this.backgroundCubeUboF32);
    this.aoUboBytes = createUboByteView(this.aoUboF32);
    this.bloomUboBytes = createUboByteView(this.bloomUboF32);
    this.bloomPrefilterUboBytes = createUboByteView(this.bloomPrefilterUboF32);
    this.tonemapUboBytes = createUboByteView(this.tonemapUboF32);
    this.fxaaUboBytes = createUboByteView(this.fxaaUboF32);
    this.fallbackSceneUboBytes = createUboByteView(this.fallbackSceneUboF32);
    this.contactShadowUboBytes = createUboByteView(this.contactShadowUboF32);
    this.hwrtDirShadowUboBytes = createUboByteView(this.hwrtDirShadowUboF32);
  }

  setMotionBlurVelocityViewProvider(provider: (() => Uint8Array | undefined) | undefined): void {
    this.motionBlurVelocityViewProvider = provider;
    this.motionBlur?.setVelocityViewProvider(provider);
  }

  setPlanarReflectionBinding(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void {
    this.planarReflectionTexId = reflectionTexId;
    this.planarReflectionBufId = uniformBufId;
  }

  markShadowContentDirty(): void {
    this.shadowCache.invalidate();
    this.typedShadowCache.invalidateAll();
  }

  invalidateShadowCache(): void {
    this.markShadowContentDirty();
    this.shadowAtlasRenderedOnce = false;
    this.lastClusterLodShadowKey = '';
  }

  private syncClusterLodShadowInvalidation(opt: KernelStandardFrameInput['clusterLod']): void {
    const key = formatClusterLodShadowCacheKey(opt);
    if (this.lastClusterLodShadowKey !== '' && this.lastClusterLodShadowKey !== key) {
      this.shadowCache.invalidate();
    }
    this.lastClusterLodShadowKey = key;
  }

  inspectShadowCache(): ShadowCacheInspection {
    return this.shadowCache.inspect();
  }

  getLastGtaoHistoryFrames(): number {
    return this.lastGtaoHistoryFrames;
  }

  private computeShadowSlots(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    elapsedSeconds?: number | undefined,
    virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
  ): StandardShadowSlotPlan {
    const plan = computeStandardShadowSlots(
      this.shadowSlotScratch,
      camera,
      lights,
      elapsedSeconds,
      virtualShadowMap,
    );
    if (plan.clipSig !== undefined && plan.clipSig !== this.lastShadowClippingSig) {
      this.lastShadowClippingSig = plan.clipSig;
      this.shadowCache.invalidate();
    }
    return plan;
  }

  private resolveDirectOutputEncoding(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    outputFormat: GPUTextureFormat,
  ): { readonly modePlusOne: number; readonly encodeSrgb: boolean; readonly exposure: number } {
    if (input.directOutput === true && input.deferredPath !== true) {
      const code = tonemapModeToCode(input.camera.tonemap);
      return {
        modePlusOne: code + 1,
        encodeSrgb: !outputFormat.endsWith('-srgb'),
        exposure: code === TONEMAP_SHADER_MODE.none ? 1.0 : (input.camera.exposure ?? 1.0),
      };
    }
    return NO_DIRECT_OUTPUT_ENCODING;
  }

  private isExternalOpaqueFogActive(topology: KernelStandardGraphTopology): boolean {
    return (
      topology.hasOpaqueFog === true &&
      topology.directTargetOutput !== true &&
      topology.compositeOnly !== true &&
      this.opaqueFogShaders !== undefined
    );
  }

  private resolveDynamicGiTranslucencyFlags(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    isMainView: boolean,
  ): number {
    if (
      !isMainView ||
      directTargetOutput ||
      input.compositeOnly === true ||
      !this.host.supportsScene4Bgl ||
      !this.host.supportsForwardExtras
    ) {
      return 0;
    }
    const hasGbuffer =
      input.deferredPath === true ||
      (input.mrtGBuffer === true && input.forwardInlineSsr?.enabled !== true);
    if (!hasGbuffer) return 0;
    const dynamicGiEntry = this.host.features.find(
      (entry) => entry.enabled !== false && entry.name.includes('dynamic-gi'),
    );
    if (dynamicGiEntry === undefined) return 0;
    //translucent inline SSR only runs when SSR is actually
    // enabled on the view, never forced on when DynamicGi Reflections are disabled without SSR.
    let flags =
      KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT |
      (input.forwardInlineSsr?.enabled === true ? KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT : 0);
    const ownership = dynamicGiEntry.getOpaqueIndirectOwnership?.();
    if (ownership?.diffuse) flags |= KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT;
    if (ownership?.specular) flags |= KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT;
    return flags;
  }

  private resolvePrevElapsedSeconds(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    isMainView: boolean,
  ): number {
    const rawElapsed = input.elapsedSeconds ?? 0;
    const currElapsed = Number.isFinite(rawElapsed) ? rawElapsed : 0;
    if (!isMainView) return currElapsed;
    const viewKey = input.camera.viewHistoryKey ?? 'default';
    const histVer = input.camera.historyVersion ?? 0;
    const w = Math.max(1, input.width | 0);
    const h = Math.max(1, input.height | 0);
    const reset =
      !this.hasSubmittedElapsedSeconds ||
      input.camera.skipTemporal === true ||
      input.compositeOnly === true ||
      viewKey !== this.lastSubmittedViewKey ||
      histVer !== this.lastSubmittedHistoryVersion ||
      w !== this.lastSubmittedWidth ||
      h !== this.lastSubmittedHeight;
    const prevElapsed = reset ? currElapsed : this.prevSubmittedElapsedSeconds;
    if (input.compositeOnly !== true && input.camera.skipTemporal !== true) {
      this.pendingSubmittedElapsedSeconds = currElapsed;
      this.pendingSubmittedViewKey = viewKey;
      this.pendingSubmittedHistoryVersion = histVer;
      this.pendingSubmittedWidth = w;
      this.pendingSubmittedHeight = h;
      this.pendingSubmittedTimeReady = true;
    } else {
      this.pendingSubmittedTimeReady = false;
    }
    return prevElapsed;
  }

  commitSubmittedElapsedTime(): void {
    this.preExposureController.commitSubmitted(this.host.assets);
    if (!this.pendingSubmittedTimeReady) return;
    this.pendingSubmittedTimeReady = false;
    this.prevSubmittedElapsedSeconds = this.pendingSubmittedElapsedSeconds;
    this.lastSubmittedViewKey = this.pendingSubmittedViewKey;
    this.lastSubmittedHistoryVersion = this.pendingSubmittedHistoryVersion;
    this.lastSubmittedWidth = this.pendingSubmittedWidth;
    this.lastSubmittedHeight = this.pendingSubmittedHeight;
    this.hasSubmittedElapsedSeconds = true;
  }

  discardSubmittedElapsedTime(): void {
    this.preExposureController.discardSubmitted();
    this.pendingSubmittedTimeReady = false;
  }

  resetSubmittedElapsedTime(): void {
    this.preExposureController.reset();
    this.hasSubmittedElapsedSeconds = false;
    this.pendingSubmittedTimeReady = false;
  }

  private supportsSceneAccel(): boolean {
    const flag = this.host.kernel.supportsSceneAccel;
    if (typeof flag === 'function') return flag.call(this.host.kernel);
    return flag === true;
  }

  private buildViewTailExtras(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    isMainView: boolean,
    externalOpaqueFog: boolean,
    hwrtDirectionalShadowActive = false,
    vsmProjectedShadowActive = false,
  ) {
    const vsmFlag =
      vsmProjectedShadowActive &&
      isMainView &&
      !directTargetOutput &&
      input.compositeOnly !== true &&
      this.host.supportsScene4Bgl &&
      this.host.supportsForwardExtras
        ? KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT
        : 0;
    return {
      externalOpaqueFog,
      solarTransmittance: input.atmosphereAerial !== undefined,
      surfaceMipBias: input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0,
      outputDither: input.outputDither ?? input.camera.outputDither,
      premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
      dynamicGiTranslucencyFlags:
        this.resolveDynamicGiTranslucencyFlags(input, directTargetOutput, isMainView) | vsmFlag,
      prevElapsedSeconds: this.resolvePrevElapsedSeconds(input, isMainView),
      hwrtDirectionalShadowActive: isMainView && hwrtDirectionalShadowActive,
      volumetricFogMaxDist: isMainView ? input.volumetricFogMaxDist : undefined,
    };
  }

  private packViewUniformsInto(
    view: KernelViewUniform,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    dirCascadeCount: number,
    atlas: ShadowAtlasLayout,
    spotShadows: readonly KernelStandardSpotShadowState[],
    pointShadows: readonly KernelStandardPointShadowState[],
    directTargetOutput: boolean,
    useCachedShadowVps = false,
    hasContactShadow = false,
    cachedVpsOverride?: readonly Float32Array[],
    cachedSplitsOverride?: Float32Array,
    isMsaa = false,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    externalOpaqueFog = false,
    hwrtDirectionalShadowActive?: boolean,
    vsmProjectedShadowActive = false,
  ): void {
    const f = view.f32;
    view.begin(input.camera);
    f[103] = resolveViewUniformExposure(
      directTargetOutput,
      directModePlusOne,
      input.camera.exposure,
      this.preExposureController.getCurrent().preExposure,
    );
    const activeCascadeVps = useCachedShadowVps
      ? (cachedVpsOverride ?? this.shadowCache.lastShadowVps)
      : this.cascadeVps;
    for (let c = 0; c < 4; c++) view.cascade(c, activeCascadeVps[c]);
    const shadowLight = shadowLightIdx >= 0 ? input.lights?.[shadowLightIdx] : undefined;
    packStandardCascadeSplits(
      view,
      f,
      shadowLight,
      input.camera,
      view === this.viewUniform,
      useCachedShadowVps,
      this.lastShadowCascadeSplits,
      cachedSplitsOverride,
    );
    view.atlasGrid(
      atlas.cols,
      atlas.rows,
      1 / atlas.width,
      1 / atlas.height,
      this.host.supportsScene4Bgl && hasShadowLight ? dirCascadeCount : 0,
    );
    const skyArgs = resolveSkylightViewArgs(
      input.skylight,
      input.ambientColor ?? this.host.defaultAmbientColor,
      DEFAULT_SKY,
      DEFAULT_GROUND,
    );
    const { shadowBias, shadowNormalBias } = resolveStandardShadowBiases(
      shadowLight,
      activeCascadeVps[0],
    );
    view.skylight(
      skyArgs.skyColor,
      skyArgs.intensity,
      skyArgs.groundColor,
      shadowBias,
      skyArgs.direction,
    );
    view.lights(
      input.lights.length,
      hasShadowLight,
      shadowLightIdx >= 0 ? shadowLightIdx : 0xffff_ffff,
      shadowLightIdx >= 0 ? dirCascadeCount : 0,
    );
    const uw = input.waterUnderwater === true;
    view.fog(
      uw ? undefined : input.fog,
      input.camera.preViewTranslation,
      uw ? undefined : input.atmosphereAerial,
    );
    packStandardViewTailUniforms(
      f,
      input,
      pointShadows,
      shadowNormalBias,
      shadowLight,
      hasContactShadow,
      isMsaa,
      spotShadows,
      activeCascadeVps,
      atlas.cols,
      atlas.rows,
      !directTargetOutput && hasTemporalNamedFeature(this.host.features),
      this.temporalFrameCounter,
      directModePlusOne,
      directEncodeSrgb,
      view === this.viewUniform ? this.buildViewSsrTail(input) : undefined,
      this.buildViewTailExtras(
        input,
        directTargetOutput,
        view === this.viewUniform,
        externalOpaqueFog,
        Boolean(hwrtDirectionalShadowActive),
        vsmProjectedShadowActive,
      ),
    );
    this.packCloudShadow(
      f,
      input.camera.position,
      view === this.viewUniform,
      input.camera.preViewTranslation,
    );
  }

  private buildViewSsrTail(input: Omit<KernelStandardFrameInput, 'objects'>) {
    const cfg = input.forwardInlineSsr ?? input.deferredSsr;
    return {
      prevViewProj: this.forwardSsrPrevViewProj,
      active: this.forwardSsrActiveThisFrame || input.deferredSsr?.enabled === true,
      maxDistance: cfg?.maxDistance ?? 12.0,
      thickness: cfg?.thickness ?? 0.2,
      maxRoughness: cfg?.maxRoughness ?? 0.65,
      hasSsaoMask: this.forwardSsaoActiveThisFrame,
    };
  }

  /** Lanes 356 to 371 of the view uniform: the cloud shadow this view's surfaces read. */
  private packCloudShadow(
    f: Float32Array,
    cameraPosition: readonly [number, number, number],
    isMainView: boolean,
    translation?: readonly [number, number, number],
  ): void {
    const t = translation;
    const shadow = this.host.cloudShadowSource?.(
      t
        ? [cameraPosition[0] - t[0], cameraPosition[1] - t[1], cameraPosition[2] - t[2]]
        : cameraPosition,
    );
    if (isMainView) {
      this.lastCloudShadow =
        shadow === undefined ? undefined : copyCloudShadowInto(this.lastCloudShadowScratch, shadow);
    }
    if (!shadow) {
      if (this.host.cloudShadowSource) this.host.assets.sceneLighting?.setCloudShadowMap(undefined);
      packCloudShadowInto(f, undefined);
      return;
    }
    this.host.assets.sceneLighting?.setCloudShadowMap(shadow.texture);
    packCloudShadowInto(f, shadow, t);
  }

  private packActiveHwrtDirShadowUniform(
    topology: KernelStandardGraphTopology,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    shadowLightIdx: number,
    extent: { readonly width: number; readonly height: number },
    hasContactShadow: boolean,
  ): { readonly hwrtActive: boolean; readonly effectiveContact: boolean } {
    if (topology.hwrtDirectionalShadow !== true) {
      return { hwrtActive: false, effectiveContact: hasContactShadow };
    }
    const shLight = shadowLightIdx >= 0 ? input.lights?.[shadowLightIdx] : undefined;
    packHwrtDirShadowUniform(
      this.hwrtDirShadowUboF32,
      input.camera,
      shLight,
      extent.width,
      extent.height,
      this.temporalFrameCounter,
      true,
    );
    return { hwrtActive: true, effectiveContact: true };
  }

  private packViewUniforms(
    topology: KernelStandardGraphTopology,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    dirCascadeCount: number,
    atlas: ShadowAtlasLayout,
    spotShadows: readonly KernelStandardSpotShadowState[],
    pointShadows: readonly KernelStandardPointShadowState[],
    directTargetOutput: boolean,
    useCachedShadowVps = false,
    hasContactShadow = false,
    isMsaa = false,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    screenDirectionalShadowActive = false,
  ): void {
    // The primary sun is shadowed even when no atlas layer is allocated.
    const forwardVsm = topology.virtualShadowMap === true && !topology.deferredPath;
    const deferredVsm = topology.virtualShadowMap === true && topology.deferredPath === true;
    const viewInput = resolveCompactViewInput(topology, input);
    this.packViewUniformsInto(
      this.viewUniform,
      viewInput,
      hasShadowLight || forwardVsm,
      shadowLightIdx,
      dirCascadeCount,
      atlas,
      spotShadows,
      pointShadows,
      directTargetOutput,
      useCachedShadowVps,
      hasContactShadow,
      undefined,
      undefined,
      isMsaa,
      directModePlusOne,
      directEncodeSrgb,
      this.isExternalOpaqueFogActive(topology),
      screenDirectionalShadowActive || forwardVsm,
      deferredVsm,
    );
  }

  private packPostUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    directExposure = 1.0,
    v2Route?: StandardOutputV2RoutePlan,
    preExposure = 1.0,
  ): void {
    const bgExposure = resolveBackgroundPassExposure(
      directModePlusOne,
      directExposure,
      preExposure,
    );
    const directBgFlags = resolveDirectBackgroundFlags(input, directModePlusOne);
    this.backgroundUboF32[0] =
      input.backgroundIntensity !== undefined && Number.isFinite(input.backgroundIntensity)
        ? Math.max(0, input.backgroundIntensity)
        : 1.0;
    this.backgroundUboF32[4] = directModePlusOne;
    this.backgroundUboF32[5] = directEncodeSrgb ? 1.0 : 0.0;
    this.backgroundUboF32[6] = bgExposure;
    this.backgroundUboF32[7] = directBgFlags;
    if (input.backgroundCubeTextureId !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      packBackgroundCubeUniform(
        this.backgroundCubeUboF32,
        this.invViewProjScratch,
        input,
        directModePlusOne,
        directEncodeSrgb,
        bgExposure,
        directBgFlags,
      );
    }
    if (input.skybox !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      this.skyboxUboF32.set(this.invViewProjScratch, 0);
      this.skyboxUboF32[16] = input.skybox.zenithColor[0];
      this.skyboxUboF32[17] = input.skybox.zenithColor[1];
      this.skyboxUboF32[18] = input.skybox.zenithColor[2];
      this.skyboxUboF32[19] = input.skybox.intensity ?? 1.0;
      this.skyboxUboF32[20] = input.skybox.horizonColor[0];
      this.skyboxUboF32[21] = input.skybox.horizonColor[1];
      this.skyboxUboF32[22] = input.skybox.horizonColor[2];
      this.skyboxUboF32[23] = 0;
      const g = input.skybox.groundColor ?? input.skybox.horizonColor;
      this.skyboxUboF32[24] = g[0];
      this.skyboxUboF32[25] = g[1];
      this.skyboxUboF32[26] = g[2];
      this.skyboxUboF32[27] = 0;
      this.skyboxUboF32[28] = directModePlusOne;
      this.skyboxUboF32[29] = directEncodeSrgb ? 1.0 : 0.0;
      this.skyboxUboF32[30] = bgExposure;
      this.skyboxUboF32[31] = directBgFlags;
    }
    if (input.camera.ao?.enabled === true || input.forwardFullDepthSsao?.enabled === true) {
      const fwdAo = input.forwardFullDepthSsao;
      packViewUnprojectParams(input.camera.proj, this.aoUboF32, 0);
      this.aoUboF32[8] = fwdAo?.enabled === true ? fwdAo.radius : (input.camera.ao?.radius ?? 0.5);
      this.aoUboF32[9] =
        fwdAo?.enabled === true ? fwdAo.intensity : (input.camera.ao?.intensity ?? 1.0);
      this.aoUboF32[10] = 1 / Math.max(1, width);
      this.aoUboF32[11] = 1 / Math.max(1, height);
      this.aoUboF32[12] = Math.max(4, Math.min(16, input.camera.ao?.samples ?? 8));
      this.aoUboF32[13] = fwdAo?.enabled === true ? Math.max(0.005, fwdAo.bias * 0.01) : 0.02;
      this.aoUboF32[14] = width;
      this.aoUboF32[15] = height;
      this.aoUboF32[16] = input.camera.ao?.thickness ?? 1.5;
      this.aoUboF32[17] = 0;
      this.aoUboF32[18] = 0;
      this.aoUboF32[19] = 0;
    }
    this.bloomUboF32[0] = input.camera.bloom?.threshold ?? 1.0;
    this.bloomUboF32[1] = input.camera.bloom?.intensity ?? 0.65;
    this.bloomUboF32[2] = input.camera.bloom?.radius ?? 0.4;
    this.bloomUboF32[3] = this.host.bloomFormat === 'rg11b10ufloat' ? 1 : 0;
    const tonemapCode = tonemapModeToCode(input.camera.tonemap);
    packStandardOutputV2FrameUniforms(
      input,
      width,
      height,
      this.host.bloomFormat,
      tonemapCode,
      this.bloomPrefilterUboF32,
      this.bloomBlurBank,
      this.v2GradeScratch,
      this.v2EncodeScratch,
      this.v2FinalScratch,
      v2Route,
      preExposure,
    );

    packTonemapOutputUbo(this.tonemapUboF32, input.camera, tonemapCode, input.camera.tonemap);

    this.fxaaUboF32[0] = 1 / Math.max(1, width);
    this.fxaaUboF32[1] = 1 / Math.max(1, height);
    this.fxaaUboF32[2] = width;
    this.fxaaUboF32[3] = height;
  }

  /**
   * Returns the `DEPTH32_FLOAT` 2d-array texture for the primary directional CSM shadow array.
   */
  getPrimaryDirShadowTexture():
    | { readonly textureId: TextureId; readonly width: number; readonly height: number }
    | undefined {
    const csmTex = this.typedShadowPool?.csmTextureId;
    if (csmTex !== undefined && this.lastCsmTileDim > 0) {
      return {
        textureId: csmTex,
        width: this.lastCsmTileDim,
        height: this.lastCsmTileDim,
      };
    }
    return undefined;
  }

  private resolveFormatShaderCode(kind: StandardFormatShaderKind): string {
    const planarWgsl =
      kind === 'planarDepthPrefilter'
        ? this.host.slots?.get('planar-reflection')?.depthPrefilterWgsl
        : undefined;
    return resolveStandardFormatShaderSource(kind, this.host.uiOverlayStraight, planarWgsl);
  }

  private getOrRegisterFormatShader(
    kind: StandardFormatShaderKind,
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId {
    const key = `${kind}:${colorFormats.join('+')}`;
    const existing = this.formatMatchedShaders.get(key);
    if (existing !== undefined) return existing;
    const code = this.resolveFormatShaderCode(kind);
    if (kind === 'planarDepthPrefilter' && !code) return 0 as ShaderProgramId;
    if (kind === 'debugLines') {
      const targetFmt = colorFormats[0] ?? this.host.outputFormat;
      const res = this.host.assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        bindGroupLayouts: DEBUG_LINES_LAYOUT,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
        colorTargets: [{ format: targetFmt, blendMode: 'alpha' as const }],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
        primitiveTopology: 'line-list',
        label: `standard.fmt.${key}`,
      });
      if (!res.ok) return 0 as ShaderProgramId;
      this.formatMatchedShaders.set(key, res.value);
      return res.value;
    }
    const isScene4Bgl = kind === 'normal' || kind === 'depth';
    const isDepthBg = kind === 'envBgDepth' || kind === 'envBgCubeDepth' || kind === 'skyboxDepth';
    const isSkybox = kind === 'skybox' || kind === 'skyboxDepth';
    const res = this.host.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint:
        kind === 'presentBlit'
          ? 'fragment'
          : isSkybox
            ? 'skybox_fs'
            : kind === 'fxaa'
              ? 'fs_final_fxaa'
              : kind.startsWith('tonemap')
                ? 'fs_grade'
                : 'fs_main',
      layoutFamilyId: isScene4Bgl ? LAYOUT_FAMILY_SCENE_4BGL : 0,
      ...(isScene4Bgl
        ? { vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD, depthFormat: 'depth32float' }
        : isDepthBg
          ? {
              depthStencil: {
                format: 'depth32float' as const,
                depthWriteEnabled: false,
                depthCompare: 'always' as const,
              },
            }
          : {}),
      ...(kind === 'uiOverlay' ? { blendMode: 'alpha' as const } : {}),
      colorFormats: [...colorFormats],
      label: `standard.fmt.${key}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.formatMatchedShaders.set(key, res.value);
    return res.value;
  }

  private resolveOverrideShaderId(
    overrideMode: KernelStandardFrameInput['overrideMode'],
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId | 0 {
    if (!this.host.supportsScene4Bgl) return 0;
    const matchesHdr = colorFormats.length === 1 && colorFormats[0] === this.host.hdrFormat;
    if (overrideMode === 'normal') {
      return matchesHdr
        ? this.host.resources.shaders.normalOverride
        : this.getOrRegisterFormatShader('normal', colorFormats);
    }
    if (overrideMode === 'depth') {
      return matchesHdr
        ? this.host.resources.shaders.depthOverride
        : this.getOrRegisterFormatShader('depth', colorFormats);
    }
    // No override for plain colour output: every executor builds a pipeline variant for the
    // pass's formats from the material's own shader, so node and custom shaders keep drawing
    // into a target whose format differs from the HDR format.
    return 0;
  }

  private resolveOutputTextureIds(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): readonly TextureOrTempId[] {
    if (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0) {
      return input.outputTextureIds;
    }
    return input.outputTextureId !== undefined ? [input.outputTextureId] : [];
  }

  private hasPostProcessingEnabled(input: Omit<KernelStandardFrameInput, 'objects'>): boolean {
    return (
      input.camera.ao?.enabled === true ||
      input.camera.sampleCount === 4 ||
      input.camera.bloom?.enabled === true ||
      input.camera.localExposure !== undefined ||
      input.camera.fxaa === true ||
      input.camera.outputEffects !== undefined ||
      input.skybox !== undefined
    );
  }

  private resolveDirectOutputConfig(input: Omit<KernelStandardFrameInput, 'objects'>): {
    readonly outputTextureIds: readonly TextureOrTempId[];
    readonly hasExternalOutputTarget: boolean;
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
  } {
    const outputTextureIds = this.resolveOutputTextureIds(input);
    const hasExternalOutputTarget = outputTextureIds.length > 0;
    const isSwapchainPreserve =
      !hasExternalOutputTarget &&
      !this.host.headless &&
      !this.hasPostProcessingEnabled(input) &&
      input.camera.clearColorOp === 'load';
    const singleDeferredExternal =
      hasExternalOutputTarget &&
      input.deferredPath === true &&
      outputTextureIds.length === 1 &&
      input.outputDepthTextureId === undefined &&
      input.camera.clearColorOp !== 'load' &&
      input.camera.clearDepthOp !== 'load' &&
      (input.outputTextureFormats === undefined ||
        (input.outputTextureFormats.length === 1 &&
          (input.outputTextureFormats[0] === this.host.outputFormat ||
            input.outputTextureFormats[0] === 'rgba8unorm')));
    const isMultiOrDirectExternal =
      hasExternalOutputTarget &&
      !singleDeferredExternal &&
      (outputTextureIds.length > 1 ||
        input.outputDepthTextureId !== undefined ||
        input.outputTextureFormats !== undefined ||
        input.camera.clearColorOp === 'load' ||
        input.camera.clearDepthOp === 'load');
    const isExplicitDirectOutput = input.directOutput === true && input.deferredPath !== true;
    const directTargetOutput =
      isExplicitDirectOutput || isMultiOrDirectExternal || isSwapchainPreserve;
    const outputColorFormats: readonly GPUTextureFormat[] =
      input.outputTextureFormats !== undefined && input.outputTextureFormats.length > 0
        ? input.outputTextureFormats
        : directTargetOutput && !hasExternalOutputTarget
          ? [this.host.outputFormat]
          : outputTextureIds.map(() => this.host.outputFormat);
    return { outputTextureIds, hasExternalOutputTarget, directTargetOutput, outputColorFormats };
  }

  private readonly directOutputFeatureScratch: KernelRenderFeature<KernelStandardPipelineFrame>[] =
    [];

  private filterDirectOutputFeatures(
    features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): readonly KernelRenderFeature<KernelStandardPipelineFrame>[] {
    const out = this.directOutputFeatureScratch;
    out.length = 0;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (f !== undefined && (f.stage === 'after-post' || f.stage === 'before-present')) {
        out.push(f);
      }
    }
    return out;
  }

  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
  ): KernelStandardShadowAtlasState | undefined {
    if (!this.host.supportsScene4Bgl) return undefined;
    const plan = this.computeShadowSlots(camera, lights, undefined, virtualShadowMap);
    if (plan.csmSlotCount === 0) this.typedShadowPool?.destroyStaticCsm(this.host.assets);
    if (plan.totalSlots === 0 && !this.typedShadowPool?.csmTextureId) return undefined;
    const pool = this.getOrCreateTypedShadowPool();
    if (pool === undefined) return undefined;
    const ensureRes = pool.ensure(
      this.host.assets,
      this.typedShadowCache,
      {
        cascadeCount: plan.csmSlotCount,
        spotCount: plan.spotShadows.length,
        pointCount: plan.pointShadows.length,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
      },
      {
        csmTileDim: plan.atlas.tileDim,
        spotTileDim: plan.atlas.tileDim,
        pointTileDim: Math.min(plan.atlas.tileDim, 512),
      },
    );
    if (!ensureRes.ok) return undefined;
    if (
      ensureRes.value.reallocatedCsm ||
      ensureRes.value.reallocatedSpot ||
      ensureRes.value.reallocatedPoint
    ) {
      this.shadowCache.invalidate();
      this.shadowAtlasRenderedOnce = false;
    }
    const primaryTex =
      ensureRes.value.csmTextureId ??
      ensureRes.value.spotTextureId ??
      ensureRes.value.pointTextureId;
    if (primaryTex === undefined) return undefined;
    this.lastCsmTileDim = plan.atlas.tileDim;
    return {
      textureId: primaryTex,
      csmTextureId: ensureRes.value.csmTextureId,
      spotTextureId: ensureRes.value.spotTextureId,
      pointTextureId: ensureRes.value.pointTextureId,
      cascadeCount: plan.totalSlots,
      atlasDim: plan.atlas.width,
      atlasWidth: plan.atlas.width,
      atlasHeight: plan.atlas.height,
      atlasCols: plan.atlas.cols,
      atlasRows: plan.atlas.rows,
      vps: this.cascadeVps,
      spotShadows: plan.spotShadows,
      pointShadow: plan.pointShadows[0],
      pointShadows: plan.pointShadows,
    };
  }

  private resolveActiveCsmSlotAndPool() {
    const csmSlot = this.host.slots?.get('csm-shadow');
    if (csmSlot === undefined) return undefined;
    const pool = this.getOrCreateTypedShadowPool();
    return pool === undefined ? undefined : { csmSlot, pool };
  }

  private resolveShadowFrameSetup(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasSkinned = false,
    internalShadowRevOverride?: number,
  ): Result<ShadowFrameSetup, KernelError> {
    const hasExternalOutput =
      input.outputTextureId !== undefined ||
      (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0);
    const hasAnyShadowCastingLight = hasExternalOutput && hasShadowCastingLight(input.lights);
    // Offscreen render-target passes with no shadow-casting lights (e.g. LUT/env/procedural bakes)
    // must not destroy the main scene's persistent shadow array pool or invalidate its shadow cache.
    if (
      (this.host.supportsScene4Bgl && input.skipScene4BglDraw === true) ||
      (hasExternalOutput && !hasAnyShadowCastingLight)
    ) {
      return ok(emptyShadowFrameSetup(this.host.shadowMapSize));
    }
    const plan = this.computeShadowSlots(
      input.camera,
      input.lights ?? [],
      input.elapsedSeconds,
      input.virtualShadowMap,
    );
    const hasShadowLight = plan.totalSlots > 0;
    const cascadeCount = Math.max(1, plan.totalSlots);
    const csmTileDim = plan.atlas.tileDim;
    const spotTileDim = plan.atlas.tileDim;
    const pointTileDim = Math.min(plan.atlas.tileDim, 512);
    const csm = this.resolveActiveCsmSlotAndPool();
    if (csm === undefined) {
      return ok(emptyShadowFrameSetup(this.host.shadowMapSize));
    }
    const { csmSlot, pool } = csm;
    const ensureRes = pool.ensure(
      this.host.assets,
      this.typedShadowCache,
      {
        cascadeCount: plan.csmSlotCount,
        spotCount: plan.spotShadows.length,
        pointCount: plan.pointShadows.length,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
      },
      { csmTileDim, spotTileDim, pointTileDim },
    );
    if (!ensureRes.ok) return ensureRes;
    const ensured = ensureRes.value;
    this.lastCsmTileDim = csmTileDim;
    this.syncClusterLodShadowInvalidation(input.clusterLod);
    const casters = resolveHostShadowCasterCounts(this.host, input.virtualShadowMap);
    const dirLight = plan.dirIdx >= 0 ? input.lights?.[plan.dirIdx] : undefined;
    const allowStaticCache =
      !hasSkinned || dirLight === undefined || dirLight.staticShadowCache !== false;
    const evalRes = csmSlot.evaluateTypedShadowFrameCache({
      assets: this.host.assets,
      pool,
      shadowCache: this.shadowCache,
      supportsScene4Bgl: this.host.supportsScene4Bgl,
      compositeOnly: input.compositeOnly === true,
      skipShadowRender: input.skipShadowRender === true,
      hasShadowLight,
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      totalSlots: plan.totalSlots,
      spotShadows: plan.spotShadows,
      pointShadows: plan.pointShadows,
      ensured,
      csmTileDim,
      spotTileDim,
      pointTileDim,
      cascadeVps: this.cascadeVps,
      cascadeLayerMasks: this.cascadeLayerMasks,
      externalRev: input.shadowCastersRevision,
      internalRev: internalShadowRevOverride ?? this.host.internalShadowCastersRevision,
      allowStaticCache,
      staggerCascades: dirLight?.staggerCascades === true,
      hasFeatureShadowDraws:
        input.customShadowDraws !== undefined && input.customShadowDraws.length > 0,
      staticCasterCount: casters.staticCasterCount,
      dynamicCasterCount: casters.dynamicCasterCount,
      staticChanges: this.host.objects.staticShadowChanges,
      dynamicChanges: this.host.objects.dynamicShadowChanges,
      staticBudgetBytes: this.host.staticShadowBudgetBytes,
      atlasRenderedOnce: this.shadowAtlasRenderedOnce,
    });
    if (!evalRes.ok) return evalRes;
    const shCache = evalRes.value;
    this.shadowAtlasRenderedOnce = shCache.renderedOnce;
    const cachedShadowTextureId =
      ensured.csmTextureId ?? ensured.spotTextureId ?? ensured.pointTextureId;
    return ok({
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      csmSlotCount: plan.csmSlotCount,
      hasShadowLight,
      cascadeCount,
      atlas: plan.atlas,
      spotShadows: plan.spotShadows,
      pointShadows: plan.pointShadows,
      spotShadowSlots: plan.spotShadowSlots,
      cachedShadowTextureId,
      csmShadowTextureId: ensured.csmTextureId,
      spotShadowTextureId: ensured.spotTextureId,
      pointShadowTextureId: ensured.pointTextureId,
      csmArrayLayers: plan.csmSlotCount > 0 ? ensured.shapes.csmArrayLayers : 0,
      spotArrayLayers: ensured.shapes.spotArrayLayers,
      pointCubeArrayLayers: ensured.shapes.pointCubeArrayLayers,
      csmTileDim,
      spotTileDim,
      pointTileDim,
      csmDirtyLayerMask: shCache.csmDirtyLayerMask,
      spotDirtyLayerMask: shCache.spotDirtyLayerMask,
      pointDirtyLayerMask: shCache.pointDirtyLayerMask,
      cachedStaticShadowTextureId: shCache.cachedStaticShadowTextureId,
      cachedPrimaryShadowTextureId: undefined,
      cachedPrimaryShadowDummyTextureId: undefined,
      primaryShadowTileDim: 0,
      renderShadowPass: shCache.renderShadowPass,
      shadowDirtySlotMask: shCache.shadowDirtySlotMask,
      shadowStaticDirtySlotMask: shCache.shadowStaticDirtySlotMask,
      shadowUseStaticLayer: shCache.shadowUseStaticLayer,
      shadowClearFullAtlas: shCache.shadowClearFullAtlas,
      shadowClearFullStaticAtlas: shCache.shadowClearFullStaticAtlas,
    });
  }

  private getOrRegisterFallbackBiasedShader(draw: KernelUniformFallbackDraw): ShaderProgramId {
    return getOrRegisterFallbackBiasedOrCustomShader(this.formatMatchedShaders, this.host, draw);
  }

  private hasAnyRectAreaLight(lights: readonly KernelStandardLightInput[]): boolean {
    for (let i = 0; i < lights.length; i++) {
      if (lights[i]?.kind === 'rect') return true;
    }
    return false;
  }

  selectFallbackDraws(
    draws: readonly KernelUniformFallbackDraw[],
    camera: KernelStandardCameraInput,
  ): void {
    selectStandardFallbackDraws(
      draws,
      camera,
      this.visibleFallbackDraws,
      this.transparentFallbackDraws,
      (draw) => this.getOrRegisterFallbackBiasedShader(draw),
    );
  }

  private resolveTonemapShaderOverrides(
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
  ): Partial<KernelStandardPipelineFrame['shaders']> {
    if (!hasColorLut) return {};
    const tonemapFormat: GPUTextureFormat = forceWitnessRgba8
      ? 'rgba8unorm'
      : this.host.outputFormat;
    const tonemapLdr = this.getOrRegisterFormatShader('tonemapLut', ['rgba8unorm']);
    return {
      tonemapLdr,
      tonemapLinearLdr: this.getOrRegisterFormatShader('tonemapLinearLut', [this.host.hdrFormat]),
      tonemapOutput:
        tonemapFormat === 'rgba8unorm'
          ? tonemapLdr
          : this.getOrRegisterFormatShader('tonemapLut', [tonemapFormat]),
    };
  }

  resolveFrameShaders(
    directTargetOutput: boolean,
    directMergedPass: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
    _useAeTex: boolean,
  ): KernelStandardPipelineFrame['shaders'] {
    const baseShaders: KernelStandardPipelineFrame['shaders'] = this.host.resources.shaders;
    const sceneFmt =
      activeSceneFormats[0] ?? (directTargetOutput ? this.host.outputFormat : this.host.hdrFormat);
    const flags =
      (directTargetOutput ? 1 : 0) |
      (directMergedPass ? 2 : 0) |
      (forceWitnessRgba8 ? 4 : 0) |
      (hasColorLut ? 8 : 0);
    if (
      this.cachedFrameShadersBase === baseShaders &&
      this.cachedFrameShadersFlags === flags &&
      this.cachedFrameShadersSceneFmt === sceneFmt &&
      this.cachedFrameShadersResult !== undefined
    ) {
      return this.cachedFrameShadersResult;
    }
    let shaders: KernelStandardPipelineFrame['shaders'] = baseShaders;
    if (directTargetOutput || sceneFmt !== this.host.hdrFormat) {
      const sceneOverrides = resolveSceneFormatShaderOverrides(
        directTargetOutput,
        directMergedPass,
        sceneFmt,
        this.host.hdrFormat,
        this.host.outputFormat,
        (kind) => this.getOrRegisterFormatShader(kind, [sceneFmt]),
      );
      if (Object.keys(sceneOverrides).length > 0) {
        shaders = overlayFrameShaders(shaders, sceneOverrides);
      }
    }
    if (forceWitnessRgba8 && this.host.outputFormat !== 'rgba8unorm') {
      shaders = overlayFrameShaders(shaders, {
        tonemapOutput: shaders.tonemapLdr,
        fxaaOutput: this.getOrRegisterFormatShader('fxaa', ['rgba8unorm']),
        presentBlitOutput: this.getOrRegisterFormatShader('presentBlit', ['rgba8unorm']),
        uiOverlayOutput: this.getOrRegisterFormatShader('uiOverlay', ['rgba8unorm']),
      });
    }
    if (hasColorLut) {
      shaders = overlayFrameShaders(
        shaders,
        this.resolveTonemapShaderOverrides(forceWitnessRgba8, hasColorLut),
      );
    }
    this.cachedFrameShadersBase = baseShaders;
    this.cachedFrameShadersFlags = flags;
    this.cachedFrameShadersSceneFmt = sceneFmt;
    this.cachedFrameShadersResult = shaders;
    return shaders;
  }

  getLastForwardScreenShadowState(): {
    readonly config: ForwardScreenShadowConfig | undefined;
    readonly fallbackReason:
      | 'channel-overflow'
      | 'coverage'
      | 'shadow-family'
      | 'no-shadow-lights'
      | undefined;
  } {
    return {
      config: this.lastForwardScreenShadowConfig,
      fallbackReason: this.lastForwardScreenShadowFallbackReason,
    };
  }

  private ensureDeferredVisibleSurfaceShaders(
    withSubsurface = false,
  ): DeferredVisibleSurfaceShaderSet {
    const cached = withSubsurface
      ? this.deferredVisibleSurfaceSssShaders
      : this.deferredVisibleSurfaceShaders;
    if (cached !== undefined) {
      return cached;
    }
    const none = (format: GPUTextureFormat) => ({ format, blendMode: 'none' as const });
    const targets = [
      none(this.host.hdrFormat),
      none('rg32uint'),
      none('r32uint'),
      none('r32uint'),
      none(withSubsurface ? 'rg32uint' : 'r32uint'),
      none('rg32uint'),
      none('rgba32uint'),
      none(this.host.hdrFormat),
    ];
    const labelSuffix = withSubsurface ? '-sss' : '';
    const make = (
      code: string,
      skinned: boolean,
      untextured: boolean,
      suffix: string,
    ): ShaderProgramId => {
      if (!this.host.supportsScene4Bgl) return 0 as ShaderProgramId;
      const res = this.host.assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer',
        layoutFamilyId: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
        ...(untextured ? { customMaterialLayout: [] } : {}),
        vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
        colorTargets: targets,
        depthFormat: 'depth32float',
        sampleCount: 1,
        label: `standard.deferred-gbuffer-visible-surface${suffix}${labelSuffix}`,
      });
      return res.ok ? res.value : (0 as ShaderProgramId);
    };
    const nativeDevice = this.host.assets.nativeGpuDevice?.();
    const usePrimId =
      nativeDevice === undefined || nativeDevice.features?.has('primitive-index') === true;
    const rigidWgsl = usePrimId
      ? WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE
      : WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID;
    const rigidUntexWgsl = usePrimId
      ? WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED
      : WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID;
    const makeOpaque = (skinned: boolean, untex: boolean, suffix: string) =>
      make(
        buildKernelDeferredGbufferVisibleSurfaceWgsl(skinned, untex, !skinned && usePrimId, true),
        skinned,
        untex,
        suffix,
      );
    const bundle = {
      rigid: make(rigidWgsl, false, false, ''),
      rigidUntextured: make(rigidUntexWgsl, false, true, '-untextured'),
      skinned: make(WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED, true, false, '-skinned'),
      skinnedUntextured: make(
        WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
        true,
        true,
        '-untextured-skinned',
      ),
      rigidOpaque: makeOpaque(false, false, '-opaque'),
      rigidUntexturedOpaque: makeOpaque(false, true, '-untextured-opaque'),
      skinnedOpaque: makeOpaque(true, false, '-skinned-opaque'),
      skinnedUntexturedOpaque: makeOpaque(true, true, '-untextured-skinned-opaque'),
    };
    if (withSubsurface) {
      this.deferredVisibleSurfaceSssShaders = bundle;
    } else {
      this.deferredVisibleSurfaceShaders = bundle;
    }
    return bundle;
  }

  private readonly transmissionMipShaders = new Map<GPUTextureFormat, ShaderProgramId>();

  private getOrRegisterTransmissionMipDownsampleShader = (
    format: GPUTextureFormat,
  ): ShaderProgramId | undefined => {
    const existing = this.transmissionMipShaders.get(format);
    if (existing !== undefined) return existing;
    if (format === 'rgba16float' && !this.host.rgba16floatRenderable) return undefined;
    const res = createTransmissionMipDownsampleShader(this.host.assets, format);
    if (!res.ok) return undefined;
    this.transmissionMipShaders.set(format, res.value);
    return res.value;
  };

  private getOrRegisterForwardShadowPunctualShader = (
    vertexEntry: 'vs_punctual' | 'vs_point_volume' | 'vs_spot_volume',
    fragmentEntry: 'fs_point' | 'fs_point_basic' | 'fs_spot' | 'fs_spot_compact' | 'fs_spot_gather',
    writeMask: number,
    cullMode: 'front' | 'back' | 'none',
    depthCompare: 'always' | 'greater-equal',
    depthFormat: GPUTextureFormat = 'depth32float',
  ): ShaderProgramId => {
    const key = `${vertexEntry}:${fragmentEntry}:${writeMask}:${cullMode}:${depthCompare}:${depthFormat}`;
    const existing = this.forwardShadowPunctualShaders.get(key);
    if (existing !== undefined) return existing;
    const code = this.host.slots?.get('csm-shadow')?.forwardShadowProjectionWgsl;
    if (code === undefined) return 0 as ShaderProgramId;
    const res = this.host.assets.registerShaderProgram({
      code,
      vertexEntryPoint: vertexEntry,
      fragmentEntryPoint: fragmentEntry,
      layoutFamilyId: LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
      vertexBufferLayouts: [],
      colorTargets: [{ format: 'rgba8unorm', writeMask }],
      cullMode,
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare,
      },
      label: `forward-shadow-${fragmentEntry}-${writeMask}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.forwardShadowPunctualShaders.set(key, res.value);
    return res.value;
  };

  private isForwardScreenShadowEligible(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sampleCount: 1 | 4,
    directTargetOutput: boolean,
  ): boolean {
    return (
      input.forwardScreenShadow?.enabled === true &&
      input.compositeOnly !== true &&
      input.outputDepthTextureId === undefined &&
      input.forwardPrepass !== false &&
      this.host.supportsScene4Bgl &&
      !directTargetOutput &&
      input.deferredPath !== true &&
      sampleCount <= 1
    );
  }

  private resolveForwardScreenShadowTargetFormat(
    directional: boolean,
    lightCount: number,
    hadShadowedLocal: boolean,
    viewFade: boolean,
    ambientOcclusion: boolean,
  ): { readonly format: 'r8unorm' | 'rgba8unorm'; readonly neutral: boolean } | undefined {
    if (!directional && lightCount === 0) {
      if (viewFade && hadShadowedLocal) {
        return { format: 'rgba8unorm', neutral: true };
      }
      return undefined;
    }
    return {
      format: lightCount > 0 || ambientOcclusion ? 'rgba8unorm' : 'r8unorm',
      neutral: false,
    };
  }

  private resolveForwardScreenShadowConfig(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: Pick<
      ShadowFrameSetup,
      'dirCascadeCount' | 'shadowLightIdx' | 'pointShadows' | 'spotShadowSlots'
    >,
    width: number,
    height: number,
    hasContactShadow: boolean,
    contactLight: KernelStandardLightInput | undefined,
    sampleCount: 1 | 4,
    directTargetOutput: boolean,
  ): ForwardScreenShadowConfig | undefined {
    this.lastForwardScreenShadowConfig = undefined;
    this.lastForwardScreenShadowFallbackReason = undefined;
    const req = input.forwardScreenShadow;
    if (
      req === undefined ||
      !this.isForwardScreenShadowEligible(input, sampleCount, directTargetOutput)
    ) {
      return undefined;
    }
    const directional = sh.dirCascadeCount > 0 || hasContactShadow;
    const ambientOcclusion = req.ambientOcclusion === true;
    const viewFade = req.viewFade === true;
    const pointShadowsPublished = req.pointShadowsPublished !== false;
    const plan = planForwardPunctualShadows({
      lights: input.lights,
      camera: input.camera,
      width,
      height,
      directional,
      ambientOcclusion,
      viewFade,
      spotShadowSlots: sh.spotShadowSlots,
      spotVps: this.cascadeVps,
      pointShadows: sh.pointShadows,
      lightEntities: req.lightEntities,
    });
    if (plan.kind === 'raw') {
      this.lastForwardScreenShadowFallbackReason = plan.reason;
      return undefined;
    }
    if (plan.point && !pointShadowsPublished) {
      this.lastForwardScreenShadowFallbackReason = 'shadow-family';
      return undefined;
    }
    const hasEnabledForwardGbufferFeature = this.host.features.some(
      (f) =>
        f.enabled !== false &&
        (f as { readonly isZeroPassBridge?: boolean }).isZeroPassBridge !== true &&
        (f.name.includes('gtao') || f.name.includes('ssr')),
    );
    const targetFormat = this.resolveForwardScreenShadowTargetFormat(
      directional,
      plan.lights.length,
      plan.hadShadowedLocal,
      viewFade,
      ambientOcclusion,
    );
    if (targetFormat === undefined) {
      this.lastForwardScreenShadowFallbackReason = 'no-shadow-lights';
      return undefined;
    }
    this.ensureMaterialFlagCache();
    // The dedicated receiver owns the explicit 2D PMREM and packed punctual/AO channels.
    // Never replace either contract with a single red-channel sample, and never feed a
    // 6-layer cubemap (such as physical-atmosphere sky IBL) into the dedicated receiver's
    // 2D PMREM `samplePmrem` binding.
    const sceneReceiver =
      targetFormat.format === 'r8unorm' &&
      !input.envPrefilter2dTextureId &&
      this.cachedSupportsSceneSunReceiver;
    if (
      hasEnabledForwardGbufferFeature ||
      (!sceneReceiver &&
        (this.cachedHasUncoveredForwardScreenShadowMat || hasCubemapOnlyForwardIbl(input)))
    ) {
      this.lastForwardScreenShadowFallbackReason = 'coverage';
      return undefined;
    }
    const spotMode: false | 'uniform' | 'compact' = !plan.spot
      ? false
      : pointShadowsPublished
        ? 'uniform'
        : 'compact';
    const cfg: ForwardScreenShadowConfig = {
      enabled: true,
      format: targetFormat.format,
      sceneReceiver,
      directional,
      contact: hasContactShadow,
      ambientOcclusion,
      aoRadius: req.aoRadius ?? 0.5,
      aoBias: req.aoBias !== undefined ? Math.max(0.005, req.aoBias * 0.01) : 0.02,
      aoIntensity: req.aoIntensity ?? 1.0,
      aoStrength: req.aoStrength ?? 0.0,
      gatherSpot: req.gatherSpot === true,
      viewFade,
      pointShadowsPublished,
      neutral: targetFormat.neutral,
      spotMode,
      plan,
    };
    this.packForwardScreenShadowUniforms(input, sh, cfg, width, height, contactLight);
    this.lastForwardScreenShadowConfig = cfg;
    this.forwardSsaoActiveThisFrame = false;
    return cfg;
  }

  private packForwardScreenShadowUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: Pick<ShadowFrameSetup, 'shadowLightIdx' | 'spotShadowSlots'>,
    cfg: ForwardScreenShadowConfig,
    width: number,
    height: number,
    contactLight: KernelStandardLightInput | undefined,
  ): void {
    packForwardScreenShadowUniformBuffer(
      {
        out: this.forwardShadowProjUboF32,
        invViewProjScratch: this.invViewProjScratch,
        invProjScratch: this.forwardShadowInvProjScratch,
        spotVols: this.forwardShadowSpotVols,
        tmpMat: this.forwardShadowTmpMat,
        cascadeVps: this.cascadeVps,
      },
      input,
      sh,
      cfg,
      width,
      height,
      contactLight,
    );
    packForwardScreenSkylightUbo(this.forwardScreenSkylightF32, this.forwardScreenSkylightU32, cfg);
    this.host.assets.setForwardScreenSkylight?.(this.forwardScreenSkylightBytes);
    this.host.assets.setForwardScreenPrefilter?.(input.envPrefilter2dTextureId);
  }

  private resolveEffectiveSceneHdrFormat(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): GPUTextureFormat {
    // Features that render directly into `targets.sceneColor` compile pipelines against
    // `this.host.hdrFormat` (`rgba16float`) and pin the scene HDR format. Features that only
    // sample `sceneColor` and write their own attachment (`samplesSceneColorOnly`) must not
    // change `sceneColor`'s format between frames with and without them.
    const hasFeatureColorFormatPin = activeFeatures.some(
      (f) =>
        f.enabled !== false &&
        f.samplesSceneColorOnly !== true &&
        (f.stage === 'after-depth' ||
          f.stage === 'after-opaque' ||
          f.stage === 'before-medium' ||
          f.stage === 'before-transparent' ||
          f.stage === 'after-transparent' ||
          f.stage === 'scene'),
    );
    // Packed `rg11b10ufloat` carries no alpha channel (reads as 1.0 in WGSL) and cannot store
    // negative Display P3 components or serve WebGPU `alphaToCoverageEnabled` pipelines, so
    // preserve `this.host.hdrFormat` (`rgba16float`) whenever tonemap propagates scene alpha,
    // targets wide-gamut Display P3 output, or any `alphaToCoverage` material is registered.
    const packedHdrIncompatible =
      input.sceneHdrFormat === 'rg11b10ufloat' &&
      (!resolveSupportsRg11b10ufloatRenderable(this.host.kernel) ||
        !supportsPackedSceneHdrFormat(input.camera) ||
        this.host.alphaToCoverageMaterials.size > 0 ||
        input.oitEnabled === true);
    return !directTargetOutput &&
      input.sceneHdrFormat !== undefined &&
      !packedHdrIncompatible &&
      !hasFeatureColorFormatPin &&
      input.needOpaqueColorSnapshot !== true
      ? input.sceneHdrFormat
      : this.host.hdrFormat;
  }

  private ensureOptionalForwardScreenShaders(
    topology: KernelStandardGraphTopology,
  ): Result<void, KernelError> {
    if (topology.forwardScreenRoute === 'route-a' && this.forwardRouteAShaders === undefined) {
      const createRouteA = this.host.slots?.get('csm-shadow')?.createForwardRouteAShaders;
      if (createRouteA !== undefined) {
        const rARes = createRouteA(this.host.assets, {
          point: this.host.supportsCubeArrayDepth,
          spot: true,
          punctual: true,
        });
        if (!rARes.ok) return rARes;
        this.forwardRouteAShaders = rARes.value;
      }
    }
    if (topology.forwardScreenRoute === 'route-b' && this.forwardRouteBShaders === undefined) {
      const createRouteB = this.host.slots?.get('csm-shadow')?.createForwardRouteBShaders;
      if (createRouteB !== undefined) {
        const rBRes = createRouteB(this.host.assets);
        if (!rBRes.ok) return rBRes;
        this.forwardRouteBShaders = rBRes.value;
      }
    }
    if (topology.hasOpaqueFog === true && this.opaqueFogShaders === undefined) {
      this.opaqueFogShaders = this.host.slots
        ?.get('atmosphere-sky')
        ?.createOpaqueFogShaderCache?.(this.host.assets);
    }
    return ok(undefined);
  }

  private needsDepthPyramidShaders(
    topology: KernelStandardGraphTopology,
    needWaterSlwDeferred: boolean,
  ): boolean {
    if (this.host.slots !== undefined && !this.host.slots.has('hzb')) return false;
    return (
      needWaterSlwDeferred ||
      topology.deferredAo === true ||
      topology.deferredSsr === true ||
      topology.forwardInlineSsr === true ||
      topology.forwardFullDepthSsao === true ||
      topology.forwardScreenRoute === 'route-a' ||
      (topology.forwardScreenRoute === 'route-b' && topology.aoEnabled === true)
    );
  }

  private needsScreenAoShaders(topology: KernelStandardGraphTopology): boolean {
    if (this.host.slots !== undefined && !this.host.slots.has('ssao')) return false;
    return (
      topology.deferredAo === true ||
      topology.forwardSsaoScale !== undefined ||
      topology.aoEnabled === true ||
      topology.forwardFullDepthSsao === true ||
      topology.forwardAoLevels !== undefined ||
      topology.forwardGtao === true
    );
  }

  private ensureOptionalWaterSlwDeferredResources(
    topology: KernelStandardGraphTopology,
    width: number,
    height: number,
  ): Result<void, KernelError> {
    if (this.waterSlwShaders === undefined) {
      const slwFactory = this.host.slots?.get('water-slw')?.createShaders;
      if (slwFactory === undefined) {
        if (!this.warnedMissingWaterSlwPlugin) {
          this.warnedMissingWaterSlwPlugin = true;
          console.warn(
            '[forgeax/render] Deferred Single-Layer Water requested without waterSlwPlugin; falling back to forward water pass (install waterSlwPlugin from @forgeax/engine/render-kernel/plugins/water-slw).',
          );
        }
        return ok(undefined);
      }
      const slwRes = slwFactory(this.host.assets, this.host.hdrFormat);
      if (!slwRes.ok) return slwRes;
      this.waterSlwShaders = slwRes.value;
    }
    const scaled = resolveRenderScaledExtent(
      width,
      height,
      topology.renderScale,
      topology.fixedSceneScale,
    );
    if (this.waterSlwBuffers === undefined) {
      const bufRes = createKernelWaterSlwTileBuffers(this.host.assets);
      if (!bufRes.ok) return bufRes;
      this.waterSlwBuffers = bufRes.value;
    }
    return this.waterSlwBuffers.ensureCapacity(scaled.width, scaled.height);
  }

  private ensureOptionalDeferredShaders(
    topology: KernelStandardGraphTopology,
    width: number,
    height: number,
  ): Result<void, KernelError> {
    const needWaterSlwDeferred =
      topology.deferredPath === true &&
      topology.hasWaterSlw === true &&
      this.host.supportsCompute &&
      this.getSlwDeferredQueues().length > 0;
    if (
      this.needsDepthPyramidShaders(topology, needWaterSlwDeferred) &&
      this.depthPyramidShaders === undefined
    ) {
      const hzbFactory = this.host.slots?.get('hzb')?.createShaders;
      if (hzbFactory !== undefined) {
        const hzbRes = hzbFactory(this.host.assets, this.host.supportsCompute);
        if (!hzbRes.ok) return hzbRes;
        this.depthPyramidShaders = hzbRes.value;
      }
    }
    if (this.needsScreenAoShaders(topology) && this.screenAoShaders === undefined) {
      const aoFactory = this.host.slots?.get('ssao')?.createScreenAoShaders;
      if (aoFactory !== undefined) {
        const aoRes = aoFactory(this.host.assets, this.host.hdrFormat, this.host.supportsCompute);
        if (!aoRes.ok) return aoRes;
        this.screenAoShaders = aoRes.value;
      }
    }
    if (topology.deferredSsr === true && this.deferredSsrShaders === undefined) {
      const ssrFactory = this.host.slots?.get('ssr')?.createDeferredSsrShaders;
      if (ssrFactory !== undefined) {
        const ssrRes = ssrFactory(this.host.assets, this.host.hdrFormat, this.host.supportsCompute);
        if (!ssrRes.ok) return ssrRes;
        this.deferredSsrShaders = ssrRes.value;
      }
    }
    if (needWaterSlwDeferred) {
      const slwRes = this.ensureOptionalWaterSlwDeferredResources(topology, width, height);
      if (!slwRes.ok) return slwRes;
    }
    return this.ensureOptionalForwardScreenShaders(topology);
  }

  private prepareFrameLensAndMotionBlur(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    effectiveOutputFormat: GPUTextureFormat,
    topology: KernelStandardGraphTopology,
    useAeTex: boolean,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): void {
    if (input.directOutput === true && input.deferredPath !== true) {
      this.activeLensPost = EMPTY_LENS_POST_HANDLES;
      this.activeMotionBlur = EMPTY_MOTION_BLUR_HANDLES;
      return;
    }
    const hasAutoExposure = activeFeatures.some(
      (f) => f.enabled !== false && f.name.includes('auto-exposure'),
    );
    const needsPostSceneColorHalf =
      topology.bloomEnabled ||
      topology.hasLensFlare === true ||
      topology.localExposure !== undefined ||
      hasAutoExposure;
    this.activeLensPost =
      this.lensPost?.prepareFrame(
        input.camera,
        effectiveOutputFormat,
        topology.lensFlareConsumerKind ?? 'grade',
        topology.lensFlarePortable === true,
        topology.hasLdrReadback === true,
        useAeTex,
        needsPostSceneColorHalf,
      ) ?? EMPTY_LENS_POST_HANDLES;
    const motionBlurUsesMsaaDepth =
      topology.sampleCount === 4 &&
      topology.needsMsaaDepthResolve !== true &&
      topology.prepassMode !== 'msaa-center-only' &&
      this.host.supportsScene4Bgl;
    this.activeMotionBlur =
      topology.hasMotionBlur === true && this.motionBlur !== undefined
        ? this.motionBlur.prepareFrame(input.camera, width, height, motionBlurUsesMsaaDepth, {
            supportsCompute: this.host.supportsCompute,
            supportsStorageTexture: this.host.supportsStorageTexture,
            rg16floatRenderable: this.host.rg16floatRenderable,
          })
        : EMPTY_MOTION_BLUR_HANDLES;
  }

  private prepareOverlays(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
    sh: Parameters<StandardRendererPassHost['prepareClusterLodForTopology']>[1] & {
      readonly shadowLightIdx: number;
    },
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
  ) {
    if (input.camera.localExposure) {
      this.localResources ??= this.host.slots
        ?.get('auto-exposure')
        ?.createLocalExposureResources?.(this.host.assets);
    }
    const postBuilt =
      this.localResources?.prepareGraph(
        baseBuilt,
        this.host,
        input,
        activeFeatures,
        baseBuilt.topology.hdrFormat,
      ) ?? baseBuilt;
    // Triangle visualization needs emission metadata, but must not schedule the
    // depth-biased cluster debug raster. The VB hit already names the winning primitive.
    const clusterLodBundle = this.host.prepareClusterLodForTopology(
      clusterTriangleIds in input && input[clusterTriangleIds] === true
        ? { ...input, clusterLodDebug: true }
        : input,
      sh,
      this.cascadeVps,
      this.cascadeCullVps,
      this.cascadeCamPositions,
      this.cascadeLayerMasks,
      width,
      height,
    );
    const resolveClusterOverlay = this.host.slots?.get('cluster-lod')?.resolveTopologyOverlay;
    const clusterBuilt =
      resolveClusterOverlay !== undefined
        ? resolveClusterOverlay(
            input.clusterLodDebug,
            postBuilt,
            clusterLodBundle,
            typeof input.clusterLod === 'object' && input.clusterLod.profileSelection === true,
            typeof input.clusterLod === 'object' && input.clusterLod.splitSelectionCut === true,
          )
        : postBuilt;
    const visBuilt = resolveStandardVisibilityTopologyOverlay(
      this.host,
      input,
      clusterBuilt,
      activeFeatures,
      width,
      height,
      clusterLodBundle.mainPlan,
    );
    const preparedVsm = this.host.prepareVirtualShadowMapForTopology(
      input,
      visBuilt.topology,
      width,
      height,
      sh.shadowLightIdx,
      visBuilt.topology.hasContactShadow === true,
    );
    if (preparedVsm && !preparedVsm.ok) return preparedVsm;
    const virtualShadowMapPlan = preparedVsm?.value;
    const resolveVsmOverlay = this.host.slots?.get('vsm')?.resolveTopologyOverlay;
    const vsmBuilt =
      resolveVsmOverlay !== undefined
        ? resolveVsmOverlay(visBuilt, virtualShadowMapPlan)
        : visBuilt;
    const lighting = this.ensureOptionalDeferredShaders(vsmBuilt.topology, width, height);
    if (!lighting.ok) return lighting;
    const geometryRoutingPlan = this.host.prepareGeometryRoutingForTopology(
      input,
      vsmBuilt.topology.sampleCount ?? 1,
      visBuilt.visibilityPlan?.active === true,
      clusterLodBundle.mainPlan,
    );
    const wantRouting = geometryRoutingPlan?.active === true;
    return {
      topology: wantRouting
        ? { ...vsmBuilt.topology, geometryRoutingDebug: true }
        : vsmBuilt.topology,
      topoKey: wantRouting ? `${vsmBuilt.topoKey}:grdbg` : vsmBuilt.topoKey,
      clusterLodBundle,
      visibilityPlan: visBuilt.visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
    };
  }

  private needsAutoExposureTexture(): boolean {
    return (
      !this.host.supportsScene4Bgl &&
      hasActiveFeatureName(this.host.features, 'kernel.auto-exposure')
    );
  }

  prepareFrameGraph(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    hasTransparent: boolean,
    shadowRevOverride: number | undefined,
    forceWitnessRgba8: boolean,
    hasSkinned = false,
  ) {
    const shadowSetupRes = this.resolveShadowFrameSetup(input, hasSkinned, shadowRevOverride);
    if (!shadowSetupRes.ok) return shadowSetupRes;
    const sh = shadowSetupRes.value;

    const directCfg = this.resolveDirectOutputConfig(input);
    const activeFeatures =
      input.directOutput === true && input.deferredPath !== true
        ? this.filterDirectOutputFeatures(this.host.features)
        : this.host.features;
    const effectiveHdrFormat = this.resolveEffectiveSceneHdrFormat(
      input,
      directCfg.directTargetOutput,
      activeFeatures,
    );
    this.prepareForwardInlineSsrState(
      input,
      width,
      height,
      effectiveHdrFormat,
      directCfg.directTargetOutput,
    );
    const customOpaqueDraws = input.customOpaqueDraws ?? EMPTY_CUSTOM_DRAWS;
    const customTransparentDraws = input.customTransparentDraws ?? EMPTY_CUSTOM_DRAWS;
    const effectiveHasTransparent = resolveEffectiveHasTransparent(
      input.camera,
      hasTransparent || customTransparentDraws.length > 0,
    );
    const activeSceneFormats = directCfg.directTargetOutput
      ? directCfg.outputColorFormats
      : [effectiveHdrFormat];
    const overrideShaderId = this.resolveOverrideShaderId(input.overrideMode, activeSceneFormats);
    const directEnc = this.resolveDirectOutputEncoding(
      input,
      activeSceneFormats[0] ?? this.host.outputFormat,
    );
    const willDirectMerge = canMergeDirectForwardOutput(input, directCfg, this.host);
    const useAeTex = this.needsAutoExposureTexture();
    const shaders = this.host.resolveFrameShaders(
      directCfg.directTargetOutput,
      willDirectMerge,
      activeSceneFormats,
      forceWitnessRgba8,
      input.camera.colorLutTextureId !== undefined,
      useAeTex,
    );

    this.temporalFrameCounter = (this.temporalFrameCounter + 1) >>> 0;
    const temporalActive = !directCfg.directTargetOutput && this.hasTemporalFeature();
    const contactLight = isStandardContactShadowDisallowed(input, directCfg.directTargetOutput)
      ? undefined
      : resolveContactShadowLight(input);
    const hasContactShadow = contactLight !== undefined;
    if (hasContactShadow) {
      packContactShadowUniform(
        this.contactShadowUboF32,
        this.invViewProjScratch,
        input,
        contactLight,
        temporalActive,
        this.temporalFrameCounter,
      );
    }

    const deferredActive =
      !directCfg.directTargetOutput && this.host.supportsScene4Bgl && input.deferredPath === true;
    const sampleCount: 1 | 4 = deferredActive
      ? 1
      : resolveStandardSampleCount(
          input,
          directCfg.directTargetOutput,
          directCfg.outputColorFormats,
        );

    const forwardShadowScale =
      !directCfg.directTargetOutput && input.renderScale !== undefined && input.renderScale < 0.999
        ? normalizeSceneScale(input.renderScale, input.fixedSceneScale)
        : undefined;
    const forwardShadowExtent = resolveRenderScaledExtent(
      width,
      height,
      forwardShadowScale,
      input.fixedSceneScale,
    );
    const forwardScreenShadow = this.resolveForwardScreenShadowConfig(
      input,
      sh,
      forwardShadowExtent.width,
      forwardShadowExtent.height,
      hasContactShadow,
      contactLight,
      sampleCount,
      directCfg.directTargetOutput,
    );
    const effectiveOutputFormat: GPUTextureFormat = forceWitnessRgba8
      ? 'rgba8unorm'
      : this.host.outputFormat;
    const effectiveHeadless = forceWitnessRgba8 || this.host.headless;
    const deferredVsShaders =
      input.deferredPath === true && input.visibleSurface !== undefined
        ? this.ensureDeferredVisibleSurfaceShaders(
            hasAnyFeatureName(activeFeatures, 'kernel.subsurface-scatter'),
          )
        : undefined;

    const generalOcclusionActive = canUseStandardGeneralOcclusion(
      input,
      directCfg.directTargetOutput,
      sampleCount,
      forwardScreenShadow !== undefined,
      this.host.supportsHzbOcclusion(),
    );
    this.host.syncOcclusionCullingFrame(input, generalOcclusionActive, width, height);
    const effectiveShaders =
      deferredVsShaders === undefined
        ? shaders
        : overlayFrameShaders(shaders, {
            deferredGbufferVisibleSurface: deferredVsShaders.rigid,
            deferredGbufferVisibleSurfaceUntextured: deferredVsShaders.rigidUntextured,
            deferredGbufferVisibleSurfaceSkinned: deferredVsShaders.skinned,
            deferredGbufferVisibleSurfaceUntexturedSkinned: deferredVsShaders.skinnedUntextured,
            deferredGbufferVisibleSurfaceOpaque: deferredVsShaders.rigidOpaque,
            deferredGbufferVisibleSurfaceUntexturedOpaque: deferredVsShaders.rigidUntexturedOpaque,
            deferredGbufferVisibleSurfaceSkinnedOpaque: deferredVsShaders.skinnedOpaque,
            deferredGbufferVisibleSurfaceUntexturedSkinnedOpaque:
              deferredVsShaders.skinnedUntexturedOpaque,
          });
    const topologyStability = resolveStandardTopologyStability(
      this.host.supportsScene4Bgl,
      directCfg.directTargetOutput,
      input,
      sh,
      effectiveHasTransparent,
    );
    const baseBuilt = this.buildFrameTopologyKey(
      input,
      sh,
      directCfg,
      width,
      height,
      topologyStability.hasTransparent,
      topologyStability.hasShadowLight,
      hasContactShadow && forwardScreenShadow === undefined,
      effectiveOutputFormat,
      effectiveHeadless,
      forwardScreenShadow === undefined
        ? undefined
        : {
            format: forwardScreenShadow.format,
            neutral: forwardScreenShadow.neutral,
            sceneReceiver: forwardScreenShadow.sceneReceiver === true,
          },
      activeFeatures,
      effectiveHdrFormat,
    );
    this.primeBuiltinShadowDepthShaders(topologyStability.primeBuiltinShadowShaders, hasSkinned);
    const overlays = this.prepareOverlays(input, baseBuilt, sh, activeFeatures, width, height);
    if ('ok' in overlays) return overlays;
    const {
      topology,
      topoKey,
      clusterLodBundle,
      visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
    } = overlays;
    const debugLinesTargetFormat: GPUTextureFormat | undefined = !topology.hasDebugLines
      ? undefined
      : topology.directTargetOutput === true
        ? (topology.outputColorFormats?.[0] ?? topology.outputFormat)
        : topology.hasBarrelDistortion === true
          ? topology.hdrFormat
          : topology.outputFormat;
    const finalShaders =
      debugLinesTargetFormat !== undefined && debugLinesTargetFormat !== this.host.outputFormat
        ? overlayFrameShaders(effectiveShaders, {
            debugLines: this.getOrRegisterFormatShader('debugLines', [debugLinesTargetFormat]),
          })
        : effectiveShaders;

    if (width > 0 && height > 0) {
      syncHostVisibleAndTemporalFrame(
        this.host,
        input,
        directCfg.directTargetOutput,
        topology,
        width,
        height,
        clusterLodBundle.cutChangedObjectIds,
      );
    }
    const framePreExp = this.preExposureController.prepareFrame(
      this.host.assets,
      input,
      directCfg.directTargetOutput,
      activeFeatures,
      width,
      height,
    );
    const hwrtShadowState = this.packActiveHwrtDirShadowUniform(
      topology,
      input,
      sh.shadowLightIdx,
      forwardShadowExtent,
      hasContactShadow,
    );
    this.packViewUniforms(
      topology,
      input,
      sh.hasShadowLight,
      sh.shadowLightIdx,
      sh.dirCascadeCount,
      sh.atlas,
      sh.spotShadows,
      sh.pointShadows,
      directCfg.directTargetOutput,
      !sh.renderShadowPass && this.shadowAtlasRenderedOnce,
      hwrtShadowState.effectiveContact,
      sampleCount > 1,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      hwrtShadowState.hwrtActive || topology.forwardScreenShadow?.sceneReceiver === true,
    );
    const volumeTable = this.clusterController.prepareVolumeGrid(
      hasLightGridFeature(activeFeatures),
      input.lights,
      sh.spotShadowSlots,
      this.viewUniform,
    );
    if (!volumeTable.ok) return volumeTable;
    const v2Route =
      input.directOutput === true && input.deferredPath !== true
        ? undefined
        : resolveStandardOutputV2Route(topology, activeFeatures);
    this.packPostUniforms(
      input,
      width,
      height,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      directEnc.exposure,
      v2Route,
      framePreExp.preExposure,
    );
    const graphRes = compileOrReuseRenderPathGraph(
      this.host.graphCache,
      topology,
      topoKey,
      activeFeatures,
      width,
      height,
      {
        slots: this.host.slots,
        historyPool: this.host.historyPool,
        depthPyramidShaders: this.depthPyramidShaders,
        deferredSsrShaders: this.deferredSsrShaders,
        screenAoShaders: this.screenAoShaders,
        waterSlwShaders: this.waterSlwShaders,
        waterSlwBuffers: this.waterSlwBuffers,
        slwDeferredQueues: this.getSlwDeferredQueues(),
        forwardRouteAShaders: this.forwardRouteAShaders,
        forwardRouteBShaders: this.forwardRouteBShaders,
        projectedDecalHandle: activeForwardDecals(activeFeatures, topology),
        opaqueFogShaders: this.opaqueFogShaders,
        defaultShadowSampler: this.host.resources.defaultShadowSampler,
        onGtaoHistoryAdvance: (frames) => {
          this.lastGtaoHistoryFrames = frames;
        },
      },
    );
    if (!graphRes.ok) return graphRes;

    this.prepareFrameLensAndMotionBlur(
      input,
      width,
      height,
      effectiveOutputFormat,
      topology,
      useAeTex,
      activeFeatures,
    );

    return ok({
      sh,
      directCfg,
      customOpaqueDraws,
      customTransparentDraws,
      effectiveHasTransparent,
      hasContactShadow,
      forwardScreenShadow,
      overrideShaderId,
      shaders: finalShaders,
      topology,
      clusterLodBundle,
      visibilityBufferPlan: visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
      graph: graphRes.value,
    });
  }

  private hasDeferredForwardOpaqueSsao(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
  ): boolean {
    if (directTargetOutput || input.deferredPath !== true || input.deferredAo?.enabled !== true) {
      return false;
    }
    const features = this.host.features;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (
        f !== undefined &&
        f.enabled !== false &&
        (f.name === 'kernel.ssgi' || f.name.includes('dynamic-gi'))
      ) {
        return false;
      }
    }
    return true;
  }

  private prepareForwardInlineSsrState(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    effectiveHdrFormat: GPUTextureFormat,
    directTargetOutput: boolean,
  ): void {
    const ssrEnabled =
      !directTargetOutput &&
      input.deferredPath !== true &&
      input.forwardPrepass !== false &&
      input.forwardInlineSsr?.enabled === true;
    const forwardSsaoActive =
      !directTargetOutput &&
      input.deferredPath !== true &&
      input.forwardPrepass !== false &&
      input.forwardFullDepthSsao?.enabled === true;
    this.forwardSsaoActiveThisFrame =
      forwardSsaoActive || this.hasDeferredForwardOpaqueSsao(input, directTargetOutput);
    if (!ssrEnabled) {
      if (this.forwardSsrWasEnabled) {
        this.host.historyPool.invalidate('forward.ssr.history');
        this.forwardSsrWasEnabled = false;
      }
      this.forwardSsrLastReadId = 0;
      this.forwardSsrLastWriteId = 0;
      this.forwardSsrActiveThisFrame = false;
      return;
    }
    const scale =
      input.renderScale !== undefined && input.renderScale < 0.999
        ? normalizeSceneScale(input.renderScale, input.fixedSceneScale)
        : 1;
    const histW = Math.max(1, Math.round(width * scale));
    const histH = Math.max(1, Math.round(height * scale));
    const historyVersion = input.forwardInlineSsr?.historyVersion ?? 0;
    if (this.forwardSsrWasEnabled && historyVersion !== this.forwardSsrLastHistoryVersion) {
      this.host.historyPool.invalidate('forward.ssr.history');
    }
    this.forwardSsrLastHistoryVersion = historyVersion;
    const slotRes = this.host.historyPool.acquire('forward.ssr.history', {
      width: histW,
      height: histH,
      format: gpuTextureFormatToCode(effectiveHdrFormat),
      exactLabel: 'ssr-scene-color-history',
    });
    if (slotRes.ok) {
      this.forwardSsrLastReadId = slotRes.value.read;
      this.forwardSsrLastWriteId = slotRes.value.write;
      this.forwardSsrActiveThisFrame = slotRes.value.historyValid;
      this.forwardSsrWasEnabled = true;
    } else {
      this.forwardSsrLastReadId = 0;
      this.forwardSsrLastWriteId = 0;
      this.forwardSsrActiveThisFrame = false;
    }
  }

  private supportsSceneDepth32Stencil8(): boolean {
    return this.host.supportsScene4Bgl && resolveSupportsDepth32FloatStencil8(this.host.kernel);
  }

  getTopologyMemoStats(): { readonly hits: number; readonly misses: number } {
    return this.topologyMemo.stats();
  }

  private buildFrameTopologyKey(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: Pick<
      ShadowFrameSetup,
      | 'hasShadowLight'
      | 'shadowUseStaticLayer'
      | 'atlas'
      | 'primaryShadowTileDim'
      | 'csmArrayLayers'
      | 'spotArrayLayers'
      | 'pointCubeArrayLayers'
      | 'shadowLightIdx'
    >,
    directCfg: {
      readonly directTargetOutput: boolean;
      readonly outputColorFormats: readonly GPUTextureFormat[];
      readonly hasExternalOutputTarget: boolean;
    },
    width: number,
    height: number,
    topologyHasTransparent: boolean,
    topologyHasShadowLight: boolean,
    hasContactShadow: boolean,
    effectiveOutputFormat: GPUTextureFormat,
    effectiveHeadless: boolean,
    forwardScreenShadow?: KernelStandardGraphTopology['forwardScreenShadow'],
    featuresOverride?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    hdrFormatOverride?: GPUTextureFormat,
  ) {
    this.ensureMaterialFlagCache();
    const effectiveHdrFormat = hdrFormatOverride ?? this.host.hdrFormat;
    const features = featuresOverride ?? this.host.features;
    const hasDebugLines = hasRenderableDebugLines(this.host);
    const hasUiOverlay =
      !(directCfg.directTargetOutput && directCfg.hasExternalOutputTarget) &&
      this.host.uiOverlayActive &&
      this.host.uiDynamicTexId !== undefined;
    const snapshotExtent =
      input.renderScale !== undefined && input.renderScale < 0.999 && !directCfg.directTargetOutput
        ? resolveRenderScaledExtent(width, height, input.renderScale, input.fixedSceneScale)
        : { width, height };
    const hasOpaqueDepthSnapshot =
      input.needOpaqueDepthSnapshot === true &&
      this.host.opaqueDepthSnapshot.textureId !== undefined &&
      this.host.opaqueDepthSnapshot.width === snapshotExtent.width &&
      this.host.opaqueDepthSnapshot.height === snapshotExtent.height;
    const hasOpaqueColorSnapshot =
      input.needOpaqueColorSnapshot === true &&
      this.host.opaqueColorSnapshot.textureId !== undefined &&
      this.host.opaqueColorSnapshot.width === snapshotExtent.width &&
      this.host.opaqueColorSnapshot.height === snapshotExtent.height;
    const supportsHzbOcclusion = this.host.supportsHzbOcclusion();
    const supportsDepth32FloatStencil8 = this.supportsSceneDepth32Stencil8();
    const forwardScreenRouteInput = resolveStandardTopologyForwardRouteInput(input);
    const csmArrayLayers = resolveTopologyCsmArrayLayers(sh.csmArrayLayers, MAX_CSM_ARRAY_LAYERS);
    const hasPlanarReflectionInline = this.planarReflectionTexId !== 0;
    const slwQueues = this.getSlwDeferredQueues();

    const memoInput = buildStandardTopologyMemoInput(
      this.host,
      this.cachedMatFlagsRev,
      {
        hasForwardOnlyDeferredMat: this.cachedHasForwardOnlyDeferredMat,
        hasFullDeferredContextYMat: this.cachedHasFullDeferredContextYMat,
        hasDeferredGbufferMat: this.cachedHasDeferredGbufferMat,
        hasSlwDeferredMat: slwQueues.length > 0,
        slwDeferredQueueCount: slwQueues.length,
      },
      input,
      {
        hasShadowLight: topologyHasShadowLight,
        shadowUseStaticLayer: sh.shadowUseStaticLayer,
        atlas: sh.atlas,
        primaryShadowTileDim: sh.primaryShadowTileDim,
        spotArrayLayers: sh.spotArrayLayers,
        pointCubeArrayLayers: sh.pointCubeArrayLayers,
      },
      csmArrayLayers,
      directCfg,
      width,
      height,
      topologyHasTransparent,
      hasContactShadow,
      effectiveOutputFormat,
      effectiveHeadless,
      effectiveHdrFormat,
      forwardScreenShadow,
      forwardScreenRouteInput,
      {
        hasDebugLines,
        hasUiOverlay,
        nativeUi: hasUiOverlay ? this.host.nativeUi : undefined,
        hasOpaqueDepthSnapshot,
        hasOpaqueColorSnapshot,
        hasPlanarReflectionInline,
        supportsHzbOcclusion,
        supportsDepth32FloatStencil8,
      },
      features,
    );
    const memoSig = buildStandardTopologyMemoSignature(memoInput);
    const memoHit = this.topologyMemo.match(memoInput, memoSig);
    if (memoHit !== undefined) return memoHit;
    return this.topologyMemo.store(
      memoSig,
      this.buildTopologyResult(
        memoInput,
        sh.shadowLightIdx,
        forwardScreenShadow,
        forwardScreenRouteInput,
      ),
    );
  }

  private buildTopologyResult(
    memoInput: ReturnType<typeof buildStandardTopologyMemoInput>,
    shadowLightIdx: number | undefined,
    forwardScreenShadow: KernelStandardGraphTopology['forwardScreenShadow'],
    forwardScreenRouteInput: ReturnType<typeof resolveStandardTopologyForwardRouteInput>,
  ) {
    const input = memoInput.input;
    const effectiveTopologyInput =
      input.unfoggedOpaque === undefined && this.host.unfoggedOpaqueMaterials.size > 0
        ? { ...input, unfoggedOpaque: true }
        : input;
    const hasHwrtDirShadow =
      input.hwrtDirectionalShadow === true &&
      shadowLightIdx !== undefined &&
      shadowLightIdx >= 0 &&
      input.lights[shadowLightIdx]?.kind === 'directional' &&
      this.supportsSceneAccel();
    const built = buildStandardTopologyKey(
      effectiveTopologyInput,
      {
        hdrFormat: memoInput.effectiveHdrFormat,
        outputFormat: memoInput.effectiveOutputFormat,
        headless: memoInput.effectiveHeadless,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCompute: memoInput.supportsCompute,
        compositeOnly: input.compositeOnly === true,
        supportsHzbOcclusion: memoInput.supportsHzbOcclusion,
        hasShadowLight: memoInput.hasShadowLight,
        hasStaticShadowLayer: memoInput.shadowUseStaticLayer,
        shadowAtlasDim: memoInput.shadowAtlasWidth,
        shadowAtlasHeight: memoInput.shadowAtlasHeight,
        primaryShadowTileDim: memoInput.primaryShadowTileDim,
        bloomFormat: this.host.bloomFormat,
        hasTransparent: memoInput.effectiveHasTransparent,
        hasDebugLines: memoInput.hasDebugLines,
        hasUiOverlay: memoInput.hasUiOverlay,
        nativeUi: memoInput.nativeUi,
        directTargetOutput: memoInput.directTargetOutput,
        ...(input.directNeedsPresentBlit === true ? { directNeedsPresentBlit: true } : {}),
        outputColorFormats: memoInput.outputColorFormats,
        hasExternalOutputTarget: memoInput.hasExternalOutputTarget,
        hasExternalDepthTarget: input.outputDepthTextureId !== undefined,
        hasBackgroundTexture:
          input.backgroundTextureId !== undefined || input.backgroundCubeTextureId !== undefined,
        hasStencil: input.stencilRef !== undefined,
        supportsDepth32FloatStencil8: memoInput.supportsDepth32FloatStencil8,
        hasTransmission:
          input.camera.skipTransparent !== true && input.camera.hasTransmission === true,
        hasContactShadow: memoInput.hasContactShadow,
        ...(hasHwrtDirShadow ? { hwrtDirectionalShadow: true } : {}),
        hasForwardOnlyDeferred: memoInput.hasForwardOnlyDeferredMat,
        hasFullDeferredContextY: memoInput.hasFullDeferredContextYMat,
        hasOpaqueDepthSnapshot: memoInput.hasOpaqueDepthSnapshot,
        hasOpaqueColorSnapshot: memoInput.hasOpaqueColorSnapshot,
        hasSingleLayerMedium: input.hasSingleLayerMedium === true,
        waterUnderwater: input.waterUnderwater === true,
        ...(forwardScreenShadow === undefined ? {} : { forwardScreenShadow }),
        forwardPositionOnlyDepth: this.host.forwardPositionOnlyDepth,
        forwardScreenRoute: resolveDecalRoute(
          this.host,
          input,
          memoInput.features,
          forwardScreenRouteInput,
          memoInput.directTargetOutput,
          forwardScreenShadow !== undefined,
        ),
        hasTypedShadowArrays: memoInput.hasShadowLight,
        csmArrayLayers: memoInput.csmArrayLayers,
        spotArrayLayers: memoInput.spotArrayLayers,
        pointCubeArrayLayers: memoInput.pointCubeArrayLayers,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
        float16Filterable: this.host.float16Filterable,
        r16floatRenderable: this.host.r16floatRenderable,
        rg16floatRenderable: this.host.rg16floatRenderable,
        rgba16floatRenderable: this.host.rgba16floatRenderable,
        supportsStorageTexture: memoInput.supportsStorageTexture,
        maxColorAttachmentBytesPerSample: this.host.maxColorAttachmentBytesPerSample,
        hasPlanarReflectionInline: memoInput.hasPlanarReflectionInline,
      },
      memoInput.features,
    );
    if (
      built.topology.deferredPath === true &&
      built.topology.hasForwardOnlyDeferred === true &&
      !this.cachedHasDeferredGbufferMat
    ) {
      return {
        featureKey: built.featureKey,
        topology: { ...built.topology, deferredForwardOnlyOcclusion: true },
        topoKey: `${built.topoKey}|dfo:1`,
      };
    }
    return built;
  }

  private uploadFallbackSkinPalette(draws: readonly KernelUniformFallbackDraw[]): void {
    // All WebGL2 skinned passes (Uniform PBR, WBOIT, Fallback Depth/Shadow) consume
    // 255-bone `SkinUniformTask` 16 KiB UBO slices directly (0 vertex textures).
    const offsets = this.fallbackSkinOffsets;
    offsets.length = draws.length;
    offsets.fill(0);
  }

  private prepareFallbackSceneUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    directEnc: { readonly modePlusOne: number; readonly encodeSrgb: boolean },
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): void {
    const shLight =
      prepared.sh.shadowLightIdx >= 0 ? input.lights?.[prepared.sh.shadowLightIdx] : undefined;
    const clusterMeta =
      this.clusterController.volumeLightGrid ??
      this.uploadFallbackClusterTexture(input.lights, prepared.sh.spotShadowSlots);
    this.fallbackSceneUboU32 ??= new Uint32Array(
      this.fallbackSceneUboF32.buffer,
      this.fallbackSceneUboF32.byteOffset,
      this.fallbackSceneUboF32.length,
    );
    packFallbackSceneUniform(
      this.fallbackSceneUboF32,
      input,
      this.host.defaultAmbientColor,
      {
        packedView: this.viewUniform,
        hasShadow: prepared.sh.hasShadowLight,
        shadowVp: this.cascadeVps[0],
        shadowVps: this.cascadeVps,
        cascadeCount: prepared.sh.dirCascadeCount,
        totalShadowSlots: prepared.sh.cascadeCount,
        spotShadowSlots: prepared.sh.spotShadowSlots,
        atlasCols: prepared.sh.atlas.cols,
        atlasRows: prepared.sh.atlas.rows,
        cascadeSplits: this.viewCascadeSplits,
        shadowMapSize: prepared.sh.atlas.width,
        shadowMapHeight: prepared.sh.atlas.height,
        shadowLight: shLight,
        hasContactMask: prepared.hasContactShadow,
        directTargetOutput: prepared.directCfg.directTargetOutput,
        preExposure: this.preExposureController.getCurrent().preExposure,
        clusterMeta,
        directOutputModePlusOne: directEnc.modePlusOne,
        directOutputEncodeSrgb: directEnc.encodeSrgb,
        ssrPrevViewProj: this.forwardSsrPrevViewProj,
        ssrActive: this.forwardSsrActiveThisFrame,
        ssrMaxDistance: input.forwardInlineSsr?.maxDistance ?? 12.0,
        ssrThickness: input.forwardInlineSsr?.thickness ?? 0.2,
        ssrMaxRoughness: input.forwardInlineSsr?.maxRoughness ?? 0.65,
        hasForwardSsaoMask: this.forwardSsaoActiveThisFrame,
        externalOpaqueFog: this.isExternalOpaqueFogActive(prepared.topology),
        surfaceMipBias: input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0,
        outputDither: input.outputDither ?? input.camera.outputDither,
        premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
      },
      this.fallbackSceneUboU32,
    );
    this.uploadFallbackSkinPalette(fallbackDraws);
  }

  private ensureFrameLabeledTargetsInto(
    topology: KernelStandardGraphTopology,
    width: number,
    height: number,
    out: {
      deferredSceneDataTextureId?: TextureId | undefined;
      cachedSceneDepthTextureId?: TextureId | undefined;
      deferredVisibleSurfaceTextureId?: TextureId | undefined;
      barrelDistortionTextureId?: TextureId | undefined;
    },
  ): void {
    const needsSceneData =
      topology.hasDeferredSceneData === true ||
      topology.deferredSsr === true ||
      topology.deferredVisibleSurface === true;
    const extent =
      needsSceneData || topology.hasLabeledSceneDepth
        ? resolveRenderScaledExtent(width, height, topology.renderScale, topology.fixedSceneScale)
        : undefined;
    out.deferredSceneDataTextureId = undefined;
    if (extent && needsSceneData) {
      const sdSlot = this.host.historyPool.acquire('deferred.scene-data.temporal', {
        width: extent.width,
        height: extent.height,
        format: gpuTextureFormatToCode(
          topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
        ),
        exactLabel: 'standard-scene-temporal',
      });
      if (sdSlot.ok) out.deferredSceneDataTextureId = sdSlot.value.write;
    }
    out.cachedSceneDepthTextureId = undefined;
    if (extent && topology.hasLabeledSceneDepth === true) {
      const sd = this.labeledSceneDepth.ensure(
        this.host.assets,
        extent.width,
        extent.height,
        'standard-scene-depth',
        gpuTextureFormatToCode(resolveStandardDepthFormat(topology)),
        0x01 | 0x04 | 0x10,
      );
      if (sd.ok) out.cachedSceneDepthTextureId = sd.value;
    }
    out.deferredVisibleSurfaceTextureId = undefined;
    if (extent && topology.deferredVisibleSurface === true) {
      const vs = this.labeledVisibleSurface.ensure(
        this.host.assets,
        extent.width,
        extent.height,
        'visible-surface',
        TEXTURE_FORMAT_RGBA32_UINT,
        0x01 | 0x04 | 0x10,
      );
      if (vs.ok) out.deferredVisibleSurfaceTextureId = vs.value;
    } else {
      this.labeledVisibleSurface.destroy(this.host.assets);
    }
    out.barrelDistortionTextureId = undefined;
    if (topology.hasBarrelDistortion === true) {
      const bd = this.labeledBarrelDistortion.ensure(
        this.host.assets,
        width,
        height,
        'standard-barrel-distortion',
        gpuTextureFormatToCode(topology.hdrFormat),
        0x01 | 0x04 | 0x10,
      );
      if (bd.ok) out.barrelDistortionTextureId = bd.value;
    } else {
      this.labeledBarrelDistortion.destroy(this.host.assets);
    }
  }

  private resolveSeededDepthStateInto(
    prepared: PreparedStandardFrameGraph,
    out: PipelineFrameScratch,
  ): void {
    const prepassMode = prepared.topology.prepassMode ?? 'none';
    const { hasOcclusionRetest, forwardTwoPhaseHzb } = resolveForwardVisibility(
      prepared.topology,
      this.host.features,
      prepassMode,
    );
    const velocityPrimesMainDepth =
      prepared.topology.hasVelocityFeature === true &&
      (prepassMode === 'single-sample' || prepared.topology.msaaTemporal === true);
    const seededDepth =
      prepared.topology.deferredPath !== true &&
      prepared.topology.directOutputMergedPass !== true &&
      prepared.topology.compositeOnly !== true &&
      !velocityPrimesMainDepth &&
      (prepassMode === 'msaa-native' ||
        (prepassMode === 'single-sample' && !hasOcclusionRetest && !forwardTwoPhaseHzb));
    out.seededDepth = seededDepth;
    out.seededMaskedPrepass = seededDepth && !this.hasAnyCustomMaskedMaterial();
    // Shared depth needs identical position math in its writer and reader.
    out.independentSkinDepth =
      prepared.topology.prepassMode === 'none' &&
      !prepared.topology.hasVelocityFeature &&
      !prepared.topology.deferredPath;
  }

  private gatherTypedShadowFrameSlices(
    sh: PreparedStandardFrameGraph['sh'],
    shadowCullIds: readonly CullId[],
  ): void {
    const csmCount = sh.csmSlotCount;
    const hasCulls = shadowCullIds.length > 0;
    this.csmVpsOut.length = csmCount;
    this.csmUbosOut.length = csmCount;
    this.csmCullsOut.length = hasCulls ? Math.min(csmCount, shadowCullIds.length) : 0;
    for (let i = 0; i < csmCount; i++) {
      this.csmVpsOut[i] = this.cascadeVps[i] as Float32Array;
      this.csmUbosOut[i] = this.cascadeViewUboBytes[i] as Uint8Array;
      if (hasCulls && i < shadowCullIds.length) {
        this.csmCullsOut[i] = shadowCullIds[i] as CullId;
      }
    }
    const spotCount = sh.spotShadows.length;
    this.spotVpsOut.length = spotCount;
    this.spotUbosOut.length = spotCount;
    this.spotCullsOut.length = 0;
    for (let i = 0; i < spotCount; i++) {
      const slot = (sh.spotShadows[i] as KernelStandardSpotShadowState).atlasSlot;
      this.spotVpsOut[i] = this.cascadeVps[slot] as Float32Array;
      this.spotUbosOut[i] = this.cascadeViewUboBytes[slot] as Uint8Array;
      if (hasCulls && slot < shadowCullIds.length) {
        this.spotCullsOut.push(shadowCullIds[slot] as CullId);
      }
    }
    const pointCount = sh.pointShadows.length;
    const pointFaces = pointCount * 6;
    this.pointVpsOut.length = pointFaces;
    this.pointUbosOut.length = pointFaces;
    this.pointCullsOut.length = 0;
    for (let p = 0; p < pointCount; p++) {
      const baseSlot = (sh.pointShadows[p] as KernelStandardPointShadowState).baseSlot;
      for (let f = 0; f < 6; f++) {
        const dst = p * 6 + f;
        const slot = baseSlot + f;
        this.pointVpsOut[dst] = this.cascadeVps[slot] as Float32Array;
        this.pointUbosOut[dst] = this.cascadeViewUboBytes[slot] as Uint8Array;
        if (hasCulls && slot < shadowCullIds.length) {
          this.pointCullsOut.push(shadowCullIds[slot] as CullId);
        }
      }
    }
  }

  private populateUniformForwardFrameFieldsInto(out: PipelineFrameScratch): void {
    const isUniform = !this.host.supportsScene4Bgl;
    out.uniformSceneColorOnly =
      isUniform && this.fallbackSceneUboF32[FALLBACK_SCENE_DIRECT_OFFSET] === 0;
    out.uniformPerPixelSun = isUniform && fallbackUsesPerPixelSun(this.fallbackSceneUboF32);
    out.uniformPrefilteredPerspective =
      isUniform && fallbackUsesPrefilteredPerspective(this.fallbackSceneUboF32);
    out.uniformShadowGatherSampler =
      isUniform && this.host.kernel.supportsUniformShadowGather === true
        ? this.host.resources.getUniformShadowGatherSampler(
            out.forwardShadowFilter,
            out.forwardPrimaryCascades,
          )
        : undefined;
  }

  private populateWaveBcdFrameFieldsInto(
    out: PipelineFrameScratch,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    shadowCullIds: readonly CullId[],
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): void {
    const sh = prepared.sh;
    this.gatherTypedShadowFrameSlices(sh, shadowCullIds);
    const oitEnabled = prepared.topology.oitEnabled === true;
    const partitionOit = this.host.slots?.get('oit')?.partitionFallbackTransparentOitDraws;
    const oitPartition =
      oitEnabled && !this.host.supportsScene4Bgl && partitionOit !== undefined
        ? partitionOit(fallbackDraws)
        : undefined;
    out.hasSceneReflectionBindings = this.host.kernel.hasSceneReflectionBindings;
    const planarPre = input.camera.planarPrefilter;
    if (prepared.topology.planarDepthPrefilter === true && planarPre !== undefined) {
      const outFmt = prepared.topology.outputColorFormats?.[0] ?? prepared.topology.outputFormat;
      out.planarDepthPrefilterShader = this.getOrRegisterFormatShader('planarDepthPrefilter', [
        outFmt,
      ]);
      packPlanarDepthPrefilterUbo(
        this.planarDepthPrefilterUboF32,
        input.camera.viewProj,
        input.camera.position,
        input.width,
        input.height,
        planarPre,
      );
      out.planarDepthPrefilterUboBytes = this.planarDepthPrefilterUboBytes;
    } else {
      out.planarDepthPrefilterShader = 0;
      out.planarDepthPrefilterUboBytes = undefined;
    }
    // The graph still projects Route A. Only the dedicated receiver overrides
    // material PSOs. A scene receiver uses its existing shadow-mask binding.
    out.forwardScreenRoute = prepared.topology.forwardScreenShadow?.sceneReceiver
      ? 'none'
      : (prepared.topology.forwardScreenRoute ?? 'none');
    out.externalOpaqueFog = this.isExternalOpaqueFogActive(prepared.topology);
    out.unfoggedOpaque =
      prepared.topology.unfoggedOpaque === true || this.host.unfoggedOpaqueMaterials.size > 0;
    out.surfaceMipBias = input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0;
    out.bloomQuality = resolveBloomQualityLevel(
      input.camera.bloomQuality ?? input.camera.bloom?.quality,
    );
    out.hasRectAreaLights = this.hasAnyRectAreaLight(input.lights);
    out.forwardLightCounts = this.clusterController.getStats();
    // Only the scene lighting owner can publish light functions, IES and
    // cookies. Unknown or extensible bindings keep the full shader.
    out.simpleMobileView =
      this.host.kernel.prefersSpecializedOpaquePbr === true &&
      this.host.assets.sceneLighting === undefined &&
      isSimpleMobileView(this.viewUniform.f32, this.viewUniform.u32);
    // A fixed-slot light can still use the atlas without a primary receiver.
    // Keep the general path until the last directional slot has gone.
    out.primaryShadowLightIndex = sh.dirCascadeCount > 0 ? sh.shadowLightIdx : undefined;
    out.forwardPrimaryCascades =
      sh.dirCascadeCount === 0 && sh.csmSlotCount > 0 ? undefined : sh.dirCascadeCount;
    out.forwardShadowFilter = forwardShadowFilter(
      sh.shadowLightIdx >= 0 ? input.lights?.[sh.shadowLightIdx] : undefined,
      this.host.supportsScene4Bgl,
    );
    this.populateUniformForwardFrameFieldsInto(out);
    out.oitEnabled = oitEnabled;
    out.oitFallbackDraws = oitPartition?.oitDraws;
    out.sortedTransparentFallbackDraws = oitPartition?.sortedTransparentDraws;
  }

  private prepareDirectEncodingAndClearColor(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): readonly [number, number, number, number] {
    const directEnc = this.resolveDirectOutputEncoding(
      input,
      prepared.topology.outputColorFormats?.[0] ?? prepared.topology.outputFormat,
    );
    if (!this.host.supportsScene4Bgl) {
      this.prepareFallbackSceneUniforms(input, prepared, directEnc, fallbackDraws);
    }
    if (
      input.camera.viewProj.length >= 16 &&
      input.camera.fogStartsAtMirror !== true &&
      input.camera.skipTemporal !== true &&
      (this.forwardSsrActiveThisFrame ||
        input.deferredSsr?.enabled === true ||
        !this.forwardSsrWasEnabled)
    ) {
      recordPreviousUnjitteredViewProj(this.forwardSsrPrevViewProj, input.camera);
    }
    const baseClearColor = input.camera.clearColor ?? this.host.defaultClearColor;
    if (directEnc.modePlusOne > 0) {
      return encodeDirectOutputClearColor(
        baseClearColor,
        directEnc.exposure,
        directEnc.modePlusOne - 1,
        directEnc.encodeSrgb,
        {
          whitePoint: input.camera.whitePoint,
          outputColorSpace: input.camera.outputColorSpace,
          premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
        },
      );
    }
    const preExp = this.preExposureController.getCurrent().preExposure;
    if (preExp !== 1.0 && !prepared.directCfg.directTargetOutput) {
      return [
        baseClearColor[0] * preExp,
        baseClearColor[1] * preExp,
        baseClearColor[2] * preExp,
        baseClearColor[3],
      ] as const;
    }
    return baseClearColor;
  }

  private hasShadowClippingActive(camera: KernelStandardCameraInput): boolean {
    return (
      (camera.clipShadows !== false &&
        (camera.clippingPlane !== undefined ||
          camera.clippingPlane1 !== undefined ||
          (camera.clippingPlanes?.length ?? 0) > 0)) ||
      this.host.clipShadowMaterials.size > 0
    );
  }

  private hasTemporalFeature(): boolean {
    return hasTemporalNamedFeature(this.host.features);
  }

  private prepareForwardAoConfig(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): KernelStandardPipelineFrame['forwardAoConfig'] {
    const config = input.forwardFullDepthSsao;
    if (config?.enabled !== true) return input.camera.ao;
    return config;
  }

  private configureFrameOcclusion(
    out: PipelineFrameScratch,
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): void {
    out.encodeDirectRowIndirectDraws =
      this.host.supportsScene4Bgl && typeof this.host.assets.getSceneRowToObjectId === 'function'
        ? this.host.encodeDirectRowIndirectDraws
        : undefined;
    out.occlusionIndirect =
      input.occlusionCandidates === true ? input.occlusionIndirect : undefined;
  }

  buildPipelineFramePayload(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    rec: FrameRecorder,
    width: number,
    height: number,
    prepared: PreparedStandardFrameGraph,
    mainCullId: CullId,
    shadowCullIds: readonly CullId[],
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    visibleTranslucencyCounts?: KernelStandardPipelineFrame['visibleTranslucencyCounts'],
  ): KernelStandardPipelineFrame {
    const vSlice = rec.writeUniform(this.viewUniform.bytes);
    populateFallbackLightingInto(
      input,
      this.fallbackLightDirScratch,
      this.fallbackLightColorIntensityScratch,
      this.fallbackAmbientScratch,
      this.fallbackFog0Scratch,
      this.fallbackFog1Scratch,
    );
    const clearColor = this.prepareDirectEncodingAndClearColor(input, prepared, fallbackDraws);
    const temporalActive = !prepared.directCfg.directTargetOutput && this.hasTemporalFeature();
    this.host.directRowIndirect.beginView();
    const forwardAoConfig = this.prepareForwardAoConfig(input);
    const sh = prepared.sh;
    // Some graph features use the frame identity to prepare their history once per recording.
    const out = new PipelineFramePayload();
    out.width = width;
    out.height = height;
    out.camera = input.camera;
    out.skybox = input.skybox;
    out.fog = input.fog;
    out.clearColor = clearColor;
    out.clearColorOp = input.camera.clearColorOp ?? 'clear';
    out.clearDepthOp = input.camera.clearDepthOp ?? 'clear';
    out.viewUniformOffset = vSlice.offset;
    out.viewUniformLength = vSlice.length;
    out.unjitteredViewUniformOffset = undefined;
    out.unjitteredViewUniformLength = undefined;
    out.mainCullId = mainCullId;
    out.shadowCullIds = shadowCullIds;
    out.cascadeCount = sh.cascadeCount;
    out.shadowMapSize = this.host.shadowMapSize;
    out.shadowAtlasCols = sh.atlas.cols;
    out.shadowAtlasRows = sh.atlas.rows;
    out.shadowTileDim = sh.atlas.tileDim;
    out.dirCascadeCount = sh.csmSlotCount;
    out.pointShadows = sh.pointShadows;
    out.spotShadowSlots = sh.spotShadowSlots;
    out.hasShadowLight = sh.hasShadowLight;
    out.renderShadowPass = sh.renderShadowPass;
    out.shadowDirtySlotMask = sh.shadowDirtySlotMask;
    out.shadowStaticDirtySlotMask = sh.shadowStaticDirtySlotMask;
    out.shadowUseStaticLayer = sh.shadowUseStaticLayer;
    out.shadowClearFullAtlas = sh.shadowClearFullAtlas;
    out.shadowClearFullStaticAtlas = sh.shadowClearFullStaticAtlas;
    out.cachedShadowTextureId = sh.cachedShadowTextureId;
    out.cachedStaticShadowTextureId = sh.cachedStaticShadowTextureId;
    out.cachedPrimaryShadowTextureId = sh.cachedPrimaryShadowTextureId;
    out.cachedPrimaryShadowDummyTextureId = sh.cachedPrimaryShadowDummyTextureId;
    out.temporalActive = temporalActive;
    out.temporalFrameIndex = this.temporalFrameCounter;
    out.backgroundTextureId = input.backgroundTextureId;
    out.backgroundUboBytes = this.backgroundUboBytes;
    out.backgroundCubeTextureId = input.backgroundCubeTextureId;
    out.backgroundCubeUboBytes = this.backgroundCubeUboBytes;
    out.envCubeTextureId = input.envCubeTextureId;
    out.envCubeSource = input.envCubeSource;
    out.envCubeTint = input.envCubeTint;
    out.envCubeIntensity = input.envCubeIntensity;
    out.envCubeMipCount = input.envCubeMipCount;
    out.envCubePrefiltered = input.envCubePrefiltered;
    out.envCubeYInverted = input.envCubeYInverted;
    out.envCubeRotation = input.envCubeRotation;
    out.envPrefilter2dTextureId = input.envPrefilter2dTextureId;
    out.envSkySh = input.envSkySh;
    out.atmosphereAerial = input.atmosphereAerial;
    out.volumetricFogMaxDist = input.volumetricFogMaxDist;
    out.skipScene4BglDraw = input.skipScene4BglDraw === true;
    out.deferredAoConfig = input.deferredAo;
    out.forwardAoConfig = forwardAoConfig;
    out.deferredSsrConfig = input.deferredSsr;
    out.compositeOnly = input.compositeOnly === true;
    out.geometryLane = input.geometryLane;
    out.occlusionCandidates = input.occlusionCandidates === true;
    out.stencilRef = input.stencilRef;
    out.sampleCount = prepared.topology.sampleCount ?? 1;
    out.hasTransparent = prepared.effectiveHasTransparent;
    out.visibleTranslucencyCounts = visibleTranslucencyCounts;
    out.skinnedObjectCount = skinnedObjectCount;
    out.supportsScene4Bgl = this.host.supportsScene4Bgl;
    out.postSampler = this.host.resources.postSampler;
    out.defaultMaterialSampler = this.host.resources.defaultMaterialSampler;
    out.defaultShadowSampler = this.host.resources.defaultShadowSampler;
    out.overrideShaderId = prepared.overrideShaderId;
    out.customOpaqueDraws = prepared.customOpaqueDraws;
    out.customTransparentDraws = prepared.customTransparentDraws;
    out.customShadowDraws = input.customShadowDraws ?? this.emptyCustomShadowDraws;
    out.customShadowQueues = this.host.customShadowQueueList;
    out.forwardScreenShadow = prepared.forwardScreenShadow;
    out.forwardShadowProjUboBytes = this.forwardShadowProjUboBytes;
    out.forwardShadowSpotVps = this.forwardShadowSpotVols;
    out.forwardShadowCameraReflected = isCameraReflected(input.camera);
    out.getForwardShadowPunctualShader = this.getOrRegisterForwardShadowPunctualShader;
    out.getTransmissionMipDownsampleShader = this.getOrRegisterTransmissionMipDownsampleShader;
    assignCustomPassFrameFields(out, this.host);
    out.dynamicGiOpaqueIndirectActive =
      (this.resolveDynamicGiTranslucencyFlags(input, prepared.directCfg.directTargetOutput, true) &
        (KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT | KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT)) !==
      0;
    out.shaders = prepared.shaders;
    out.defaultWhiteTexture = this.host.resources.defaultWhiteTexture;
    out.defaultFlatNormalTexture = this.host.resources.defaultFlatNormalTexture;
    out.defaultShadowTexture = this.host.resources.defaultShadowTexture;
    out.defaultEnvCubeTexture = this.host.resources.defaultEnvCubeTexture;
    out.sceneLightModifiers = this.host.assets.sceneLighting?.getLightModifiers?.();
    out.sceneLightFunctionAtlas = this.host.assets.sceneLighting?.getLightFunctionAtlas?.();
    out.cloudShadow = this.lastCloudShadow;
    out.hasContactShadow = prepared.hasContactShadow;
    out.hasShadowClipping = this.hasShadowClippingActive(input.camera);
    out.hasMaterialClipping = this.host.clipMaterials.size > 0;
    out.hasAlphaHash = this.host.alphaHashMaterials.size > 0;
    out.hasLodFade = this.host.hasLodFade === true;
    out.hasAlphaToCoverage = this.host.alphaToCoverageMaterials.size > 0;
    this.resolveSeededDepthStateInto(prepared, out);
    out.contactShadowUboBytes = this.contactShadowUboBytes;
    out.hwrtDirShadowUboBytes = this.hwrtDirShadowUboBytes;
    out.colorLutTextureId = input.camera.colorLutTextureId ?? (0 as TextureId);
    out.fallbackSceneUboBytes = this.fallbackSceneUboBytes;
    out.fallbackSkinTexId = this.fallbackSkinTexId;
    out.fallbackSkinOffsets = this.fallbackSkinOffsets;
    out.fallbackClusterTexId = this.clusterController.fallbackTextureId;
    out.volumeLightGrid = this.clusterController.volumeLightGrid;
    out.ssrHistoryReadId = this.forwardSsrLastReadId;
    out.ssrHistoryWriteId = this.forwardSsrLastWriteId;
    out.uiOverlayTexId = this.host.uiDynamicTexId;
    out.uiOverlayActive =
      !(prepared.directCfg.directTargetOutput && prepared.directCfg.hasExternalOutputTarget) &&
      this.host.uiOverlayActive;
    out.debugLineBuffer = this.host.debugLineBuffer;
    out.debugLineVertexCount = this.host.debugLineVertexCount;
    out.readbackTicketId = input.readbackTicketId;
    out.hdrReadbackTicketId = input.hdrReadbackTicketId;
    out.ldrReadbackTicketId = input.ldrReadbackTicketId;
    out.visibleSurfaceReadbackTicketId = input.visibleSurfaceReadbackTicketId;
    out.clusterLodPlans = prepared.clusterLodBundle.allPlans;
    out.clusterLodMainPlan = prepared.clusterLodBundle.mainPlan;
    out.clusterLodShadowPlans = prepared.clusterLodBundle.shadowPlans;
    out.clusterLodDebugActive = Boolean(
      prepared.topology.clusterLodDebug && prepared.clusterLodBundle.mainPlan?.active,
    );
    out.geometryRoutingPlan = prepared.geometryRoutingPlan;
    out.geometryRoutingReadbackTicketId = input.geometryRoutingReadbackTicketId;
    out.visibilityBufferPlan = prepared.visibilityBufferPlan;
    out.virtualShadowMapPlan = prepared.virtualShadowMapPlan;
    out.visibilityHitReadbackTicketId = input.visibilityHitReadbackTicketId;
    out.visibilityMaskReadbackTicketId = input.visibilityMaskReadbackTicketId;
    out.visibilityGbufferReadbackTickets = input.visibilityGbufferReadbackTickets;
    out.snapshotCopies = input.snapshotCopies;
    out.extraReadbacks = input.extraReadbacks;
    out.outputTextureId = prepared.directCfg.outputTextureIds[0];
    out.outputTextureIds = prepared.directCfg.outputTextureIds;
    out.outputColorLayer = input.outputColorLayer ?? 0;
    out.outputColorMipLevel = input.outputColorMipLevel ?? 0;
    out.outputDepthTextureId = input.outputDepthTextureId;
    out.fallbackDraws = fallbackDraws;
    out.fallbackLightDir = this.fallbackLightDirScratch;
    out.fallbackLightColorIntensity = this.fallbackLightColorIntensityScratch;
    out.fallbackAmbient = this.fallbackAmbientScratch;
    out.fallbackFog0 = this.fallbackFog0Scratch;
    out.fallbackFog1 = this.fallbackFog1Scratch;
    out.cascadeVps = this.cascadeVps;
    out.cascadeViewUboBytes = this.cascadeViewUboBytes;
    out.skyboxUboBytes = this.skyboxUboBytes;
    out.aoUboBytes = this.aoUboBytes;
    out.bloomUboBytes = this.bloomUboBytes;
    out.bloomBlurUboBytes = this.bloomBlurBank.bytes;
    out.bloomBlurHorizUboBytes = this.bloomBlurBank.horizBytes;
    out.bloomBlurVertUboBytes = this.bloomBlurBank.vertBytes;
    out.bloomFormat = this.host.bloomFormat;
    out.tonemapUboBytes = this.tonemapUboBytes;
    out.fxaaUboBytes = this.fxaaUboBytes;
    out.lensPost = this.activeLensPost;
    out.localExposure = this.localResources?.active;
    out.motionBlur = this.activeMotionBlur;
    out.shadowBindSet = 0;
    out.lights = input.lights;
    out.skylight = input.skylight;
    out.gbufferNormalMode = resolveEffectiveGbufferNormalMode(
      prepared.topology,
      input.gbufferNormalMode,
    );
    out.renderScale = prepared.topology.renderScale;
    out.fixedSceneScale = prepared.topology.fixedSceneScale;
    out.deltaSeconds = input.deltaSeconds;
    out.elapsedSeconds = input.elapsedSeconds;
    out.userData = input.userData;
    out.recorder = rec;
    out.csmShadowTextureId = sh.csmShadowTextureId;
    out.spotShadowTextureId = sh.spotShadowTextureId;
    out.pointShadowTextureId = sh.pointShadowTextureId;
    out.csmArrayLayers = sh.csmArrayLayers;
    out.spotArrayLayers = sh.spotArrayLayers;
    out.pointCubeArrayLayers = sh.pointCubeArrayLayers;
    out.csmShadowTileDim = sh.csmTileDim;
    out.spotShadowTileDim = sh.spotTileDim;
    out.pointShadowTileDim = sh.pointTileDim;
    out.csmDirtyLayerMask = sh.csmDirtyLayerMask;
    out.spotDirtyLayerMask = sh.spotDirtyLayerMask;
    out.pointDirtyLayerMask = sh.pointDirtyLayerMask;
    out.csmShadowVps = this.csmVpsOut;
    out.spotShadowVps = this.spotVpsOut;
    out.pointShadowVps = this.pointVpsOut;
    out.csmShadowViewUboBytes = this.csmUbosOut;
    out.spotShadowViewUboBytes = this.spotUbosOut;
    out.pointShadowViewUboBytes = this.pointUbosOut;
    out.csmShadowCullIds = this.csmCullsOut;
    out.spotShadowCullIds = this.spotCullsOut;
    out.pointShadowCullIds = this.pointCullsOut;
    out.cascadeSplits = this.lastShadowCascadeSplits;
    out.defaultSpotShadowTextureId = this.host.resources.defaultSpotShadowTexture;
    out.ltcLambertTextureId = this.host.resources.ltcLambertTexture;
    out.ltcGgxTextureId = this.host.resources.ltcGgxTexture;
    out.planarReflectionTextureId = this.planarReflectionTexId;
    out.planarReflectionUniformBufferId = this.planarReflectionBufId;
    out.defaultPlanarReflectionTextureId = this.host.resources.defaultPlanarReflectionTexture;
    out.defaultPlanarReflectionUniformBufferId =
      this.host.resources.defaultPlanarReflectionUniformBuffer;
    out.neutralAutoExposureCandidateBuf = this.host.resources.neutralAutoExposureCandidateBuf;
    out.r16floatRenderable = this.host.r16floatRenderable;
    out.rg16floatRenderable = this.host.rg16floatRenderable;
    out.rgba16floatRenderable = this.host.rgba16floatRenderable;
    out.float16Filterable = this.host.float16Filterable;
    out.supportsCubeArrayDepth = this.host.supportsCubeArrayDepth;
    out.supportsStorageTexture = this.host.supportsStorageTexture;
    out.bloomPrefilterUboBytes = this.bloomPrefilterUboBytes;
    out.standardOutputV2GradeUboBytes = this.v2GradeScratch.bytes;
    out.standardOutputV2EncodeUboBytes = this.v2EncodeScratch.bytes;
    out.standardOutputV2FinalUboBytes = this.v2FinalScratch.bytes;
    out.getFilmicLut = this.host.resources.getFilmicLut;
    out.getForwardDfgLut = this.host.resources.getForwardDfgLut;
    out.getStandardOutputV2Shader = this.host.resources.getStandardOutputV2Shader;
    out.getPresentBlitMsaaShader = this.host.resources.getPresentBlitMsaaShader;
    out.getDeferredGbufferOpaqueShader = this.host.resources.getDeferredGbufferOpaqueShader;
    out.getBloomDownsampleComputeShader = this.host.resources.getBloomDownsampleComputeShader;
    out.getUniformPbrShader = this.host.resources.getUniformPbrShader;
    out.getUniformPbrOitShader = this.host.resources.getUniformPbrOitShader;
    out.getFallbackBiasedShader = this.boundGetFallbackBiasedShader;
    writeUnjitteredViewUniformSlice(
      input.camera.unjitteredViewProj,
      this.host.features,
      this.viewUniform.f32,
      this.viewUniform.bytes,
      this.savedViewProjScratch,
      rec,
      out,
    );
    out.cachedOpaqueDepthTextureId = prepared.topology.hasOpaqueDepthSnapshot
      ? this.host.opaqueDepthSnapshot.textureId
      : undefined;
    out.cachedOpaqueColorTextureId = prepared.topology.hasOpaqueColorSnapshot
      ? this.host.opaqueColorSnapshot.textureId
      : undefined;
    this.ensureFrameLabeledTargetsInto(prepared.topology, width, height, out);
    out.hasTexturedMaterial = this.hasAnyTexturedMaterial();
    this.configureFrameOcclusion(out, input);
    out.waterUnderwater = input.waterUnderwater === true;
    const preExpState = this.preExposureController.getCurrent();
    out.preExposure = preExpState.preExposure;
    out.oneOverPreExposure = preExpState.oneOverPreExposure;
    out.prevPreExposure = preExpState.prevPreExposure;
    out.prevSceneColorPreExposureCorrection = preExpState.prevSceneColorPreExposureCorrection;
    this.populateWaveBcdFrameFieldsInto(out, input, prepared, shadowCullIds, fallbackDraws);
    return out;
  }

  private primeBuiltinShadowDepthShaders(prime: boolean, hasSkinned: boolean): void {
    if (!prime) return;
    const shaders = this.host.resources.shaders;
    if (shaders === undefined) return;
    void shaders.shadow;
    if (this.cachedHasMaskedMat) void shaders.shadowMasked;
    if (hasSkinned) {
      void shaders.skinnedShadowOpaque;
      if (this.cachedHasMaskedMat) void shaders.skinnedShadow;
    }
  }

  private ensureMaterialFlagCache(): void {
    const rev = this.host.materialsRevision;
    if (this.cachedMatFlagsRev === rev) return;
    this.cachedMatFlagsRev = rev;
    const flags = scanStandardMaterialFlags(this.host.materials);
    this.cachedHasTexturedMat = flags.hasTextured;
    this.cachedHasMaskedMat = flags.hasMasked;
    this.cachedHasCustomMaskedMat = flags.hasCustomMasked;
    this.cachedHasForwardOnlyDeferredMat = flags.hasForwardOnlyDeferred;
    this.cachedHasDeferredGbufferMat = flags.hasDeferredGbuffer;
    this.cachedHasUncoveredForwardScreenShadowMat = flags.hasUncoveredForwardScreenShadow;
    this.cachedSupportsSceneSunReceiver = flags.supportsSceneSunReceiver;
    this.cachedHasFullDeferredContextYMat = flags.hasFullDeferredContextY;
  }

  private hasAnyCustomMaskedMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasCustomMaskedMat;
  }

  private hasAnyTexturedMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasTexturedMat;
  }

  getLastClusterLightingStats(): KernelClusterLightingStats {
    return this.clusterController.getStats();
  }

  getLastClusterFallbackUpload(): {
    readonly writeBytes: number;
    readonly rows: number;
    readonly rowBytes: number;
    readonly generation: number;
  } {
    return this.clusterController.getLastFallbackUpload();
  }

  private uploadFallbackClusterTexture(
    lights: readonly KernelStandardLightInput[],
    spotShadowSlots?: readonly { readonly lightIndex: number; readonly slot: number }[],
  ): KernelClusterFallbackTextureMeta {
    return this.clusterController.uploadFallbackTexture(lights, spotShadowSlots, this.viewUniform);
  }

  updateClusterLightingForFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
  ): Uint32Array | undefined {
    return this.clusterController.updateForFrame(input, width, height);
  }

  snapshotPrevShadowStateForPlanar(
    planarCaptures: readonly KernelStandardPlanarCaptureInput[] | undefined,
  ): boolean {
    const hadShadow = this.shadowAtlasRenderedOnce;
    if (hadShadow && planarCaptures !== undefined && planarCaptures.length > 0) {
      copyPrevShadowStateForPlanar(
        this.prevPlanarShadowVps,
        this.prevPlanarShadowSplits,
        this.shadowCache.lastShadowVps,
        this.lastShadowCascadeSplits,
        MAX_SHADOW_SLOTS,
      );
    }
    return hadShadow;
  }

  private recordSinglePlanarCapture(
    rec: FrameRecorder,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    cap: KernelStandardPlanarCaptureInput,
    cullId: CullId,
    hadShadowAtlasBeforeFrame: boolean,
    customBuckets: number,
  ): void {
    const capW = Math.max(1, cap.width | 0);
    const capH = Math.max(1, cap.height | 0);
    const capHasShadow =
      prepared.sh.hasShadowLight &&
      hadShadowAtlasBeforeFrame &&
      prepared.sh.cachedShadowTextureId !== undefined;
    const capFrameInput: Omit<KernelStandardFrameInput, 'objects'> = {
      ...input,
      width: capW,
      height: capH,
      camera: cap.camera,
    };
    this.packViewUniformsInto(
      this.planarViewUniform,
      capFrameInput,
      capHasShadow,
      prepared.sh.shadowLightIdx,
      prepared.sh.dirCascadeCount,
      prepared.sh.atlas,
      prepared.sh.spotShadows,
      prepared.sh.pointShadows,
      true,
      true,
      false,
      this.prevPlanarShadowVps,
      this.prevPlanarShadowSplits,
    );
    const vSlice = rec.writeUniform(this.planarViewUniform.bytes);
    const extraBindings = buildPlanarExtraBindings(
      rec,
      capHasShadow,
      prepared.sh.cachedShadowTextureId,
      input.envCubeTextureId,
    );
    const colorLoadOp = recordPlanarCaptureBackground(
      rec,
      {
        hdrFormat: this.host.hdrFormat,
        postSampler: this.host.resources.postSampler,
        skyboxShader: this.host.resources.shaders.skybox,
        envBgShader: this.host.resources.shaders.envBackground,
        envBgCubeShader: this.host.resources.shaders.envBackgroundCube,
        invViewProjScratch: this.invViewProjScratch,
        planarSkyboxUboF32: this.planarSkyboxUboF32,
        planarSkyboxUboBytes: this.planarSkyboxUboBytes,
        planarBackgroundCubeUboF32: this.planarBackgroundCubeUboF32,
        planarBackgroundCubeUboBytes: this.planarBackgroundCubeUboBytes,
        backgroundUboBytes: this.backgroundUboBytes,
        getFormatShader: (kind, formats) => this.getOrRegisterFormatShader(kind, formats),
      },
      input,
      cap,
      capW,
      capH,
    );
    encodePlanarCaptureGeometryPass({
      rec,
      cap,
      capW,
      capH,
      colorLoadOp,
      clearColor: cap.clearColor ?? cap.camera.clearColor ?? this.host.defaultClearColor,
      overrideShaderId: this.resolveOverrideShaderId(input.overrideMode, [cap.outputFormat]),
      cullId,
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      extraBindings,
      drawTransparent: cap.hasTransparent !== false && prepared.effectiveHasTransparent,
      customBuckets,
    });
  }

  recordPlanarCapturePasses(
    rec: FrameRecorder,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    planarCullIds: readonly CullId[],
    hadShadowAtlasBeforeFrame: boolean,
  ): void {
    const captures = input.planarCaptures;
    if (
      !this.host.supportsScene4Bgl ||
      input.skipScene4BglDraw === true ||
      captures === undefined ||
      captures.length === 0 ||
      planarCullIds.length === 0
    ) {
      return;
    }
    const customBuckets =
      input.camera.transparentQueueCount !== undefined && input.camera.transparentQueueCount > 1
        ? input.camera.transparentQueueCount
        : 0;
    for (let i = 0; i < captures.length; i++) {
      const cullId = planarCullIds[i];
      if (cullId === undefined) continue;
      this.recordSinglePlanarCapture(
        rec,
        input,
        prepared,
        captures[i] as KernelStandardPlanarCaptureInput,
        cullId,
        hadShadowAtlasBeforeFrame,
        customBuckets,
      );
    }
  }

  private clearTransientHandles(): void {
    this.screenAoShaders = undefined;
    this.depthPyramidShaders = undefined;
    this.deferredSsrShaders = undefined;
    this.waterSlwShaders = undefined;
    this.waterSlwBuffers = undefined;
    this.forwardRouteAShaders = undefined;
    this.forwardRouteBShaders = undefined;
    this.opaqueFogShaders = undefined;
    this.planarReflectionTexId = 0;
    this.planarReflectionBufId = 0;
    this.typedShadowCache.invalidateAll();
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
  }

  resetForRecovery(): void {
    this.preExposureController.reset();
    this.formatMatchedShaders.clear();
    this.lensPost?.resetForRecovery();
    this.localResources = undefined;
    this.motionBlur?.resetForRecovery();
    this.typedShadowPool?.reset();
    this.clearTransientHandles();
    this.labeledSceneDepth.reset();
    this.labeledVisibleSurface.reset();
    this.labeledBarrelDistortion.reset();
  }

  private destroyLabeledDepthSlots(): void {
    this.labeledSceneDepth.destroy(this.host.assets);
    this.labeledVisibleSurface.destroy(this.host.assets);
    this.labeledBarrelDistortion.destroy(this.host.assets);
  }

  releaseTransientResources(): void {
    this.localResources?.dispose();
    this.motionBlur?.trim();
    this.typedShadowPool?.destroy(this.host.assets);
    this.typedShadowCache.invalidateAll();
    this.shadowCache.invalidate();
    this.shadowAtlasRenderedOnce = false;
    this.destroyLabeledDepthSlots();
  }

  dispose(): void {
    this.preExposureController.reset();
    const assets = this.host.assets;
    disposeStandardPassShaderCaches({
      assets,
      formatMatchedShaders: this.formatMatchedShaders,
      forwardShadowPunctualShaders: this.forwardShadowPunctualShaders,
      deferredVisibleSurfaceShaders: this.deferredVisibleSurfaceShaders,
      deferredVisibleSurfaceSssShaders: this.deferredVisibleSurfaceSssShaders,
      screenAoShaders: this.screenAoShaders,
      depthPyramidShaders: this.depthPyramidShaders,
      deferredSsrShaders: this.deferredSsrShaders,
      forwardRouteAShaders: this.forwardRouteAShaders,
      forwardRouteBShaders: this.forwardRouteBShaders,
      opaqueFogShaders: this.opaqueFogShaders,
    });
    for (const sid of this.transmissionMipShaders.values()) {
      assets.destroyShaderProgram(sid);
    }
    this.transmissionMipShaders.clear();
    destroyKernelWaterSlwShaders(assets, this.waterSlwShaders);
    this.waterSlwBuffers?.dispose();
    this.waterSlwShaders = undefined;
    this.waterSlwBuffers = undefined;
    this.deferredVisibleSurfaceShaders = undefined;
    this.deferredVisibleSurfaceSssShaders = undefined;
    this.lensPost?.dispose();
    this.localResources?.dispose();
    this.motionBlur?.dispose();
    this.lastGtaoHistoryFrames = 0;
    this.typedShadowPool?.destroy(assets);
    this.clearTransientHandles();
    this.destroyLabeledDepthSlots();
    if (this.fallbackSkinTexId !== undefined) {
      assets.destroyDynamicTexture(this.fallbackSkinTexId);
      this.fallbackSkinTexId = undefined;
    }
    this.clusterController.dispose();
    this.visibleFallbackDraws.length = 0;
    this.transparentFallbackDraws.length = 0;
  }
}
