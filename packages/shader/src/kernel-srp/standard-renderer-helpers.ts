import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
import type { CachedMaterialRecord } from './standard-renderer-resources.js';
import { isVirtualShadowMapOptionEnabled } from './virtual-shadow-map/vsm-types.js';
// Internal pure packing, topology, texture-upload, and culling helpers for KernelStandardSceneRenderer.

import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import { computeAtmosphereHeightFogContribution } from './atmosphere-height-fog.js';
import { resolveBloomQualityLevel } from './bloom-kernels.js';
import { computePointShadowFaceMatricesReverseZ } from './csm-math.js';
import { ATMOSPHERE_SKY_FEATURE_NAME } from './features/atmosphere-sky-feature.js';
import { FEATURE_SCENE_VELOCITY } from './features/scene-velocity-feature.js';
import type { KernelRenderFeature } from './kernel-interfaces.js';
import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type KernelAssetApi,
  type KernelTextureDesc,
  type RenderKernelExecutionTarget,
} from './kernel-interfaces.js';
import type {
  CullId,
  MaterialId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from './kernel-primitives.js';
import {
  gpuTextureFormatToCode,
  isCompressedTextureFormat,
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  type TextureFormatCode,
} from './kernel-primitives.js';
import type { LensFlareConsumerKind } from './lens-post.js';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
} from './math.js';
import { packDirectOutputUniform, resolveOutputPremultipliedAlpha } from './output-effects.js';
import { SCENE_DELTA_HEADER_BYTES, type SceneDeltaWriter } from './scene-delta.js';
import { quantizeDistSqU16 } from './scene-objects.js';
import {
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  type KernelViewUniform,
  writeKernelMaterialUniform,
} from './shared-shaders.js';
import type {
  KernelStandardGraphTopology,
  KernelStandardPrepassMode,
} from './standard-graph-passes.js';
import {
  computePreViewTranslationF64,
  encodeKernelShadingModelCode,
  getCachedBufferI32View,
  getCachedBufferU32View,
  KERNEL_VIEW_FLAG_IS_ORTHO,
  VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET,
  VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET,
  VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET,
  VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET,
  VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET,
} from './standard-material-contract.js';
import { MAX_SPOT_SHADOW_SLOTS } from './standard-renderer-resources.js';
import type {
  KernelStandardAtmosphereAerialInput,
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardPipelineFrame,
  KernelStandardPlanarCaptureInput,
  KernelStandardPointShadowState,
  KernelStandardSpotShadowState,
  KernelStandardTextureInput,
  KernelUniformFallbackDraw,
} from './types.js';

export const MATERIAL_UBO_FLOATS = 80;
const GPU_TEX_COPY_DST = 0x02;
export const GPU_TEX_TEXTURE_BINDING = 0x04;
export const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export function writeMaterialUvTransform(
  out: Float32Array,
  uv: KernelStandardMaterialInput['uvTransform'],
): void {
  if (uv === undefined) {
    out[16] = 1;
    out[17] = 0;
    out[18] = 0;
    out[19] = 1;
    out[20] = 0;
    out[21] = 0;
  } else {
    out[16] = uv[0];
    out[17] = uv[1];
    out[18] = uv[2];
    out[19] = uv[3];
    out[20] = uv[4];
    out[21] = uv[5];
  }
  out[22] = 0;
  out[23] = 0;
}

export function encodeFeatureTopologyKey(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): string {
  const len = features.length;
  if (len === 0) return '';
  if (len === 1) {
    const f = features[0];
    return f !== undefined && f.enabled !== false ? `${f.stage}:${f.name}` : '';
  }
  let out = '';
  for (let i = 0; i < len; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false) {
      out = out.length === 0 ? `${f.stage}:${f.name}` : `${out},${f.stage}:${f.name}`;
    }
  }
  return out;
}

export function isFloat32FormatCode(code: TextureFormatCode): boolean {
  return code === 12 || code === 13 || code === 17;
}

export function resolveTextureUploadConfig(input: KernelStandardTextureInput): {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly shouldGenerateMips: boolean;
  readonly usage: number;
  readonly payload: Uint8Array | undefined;
} {
  const width = Math.max(1, input.width | 0);
  const height = Math.max(1, input.height | 0);
  const format: TextureFormatCode =
    input.format === undefined
      ? ((input.srgb === true
          ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB
          : TEXTURE_FORMAT_RGBA8_UNORM) as TextureFormatCode)
      : typeof input.format === 'string'
        ? gpuTextureFormatToCode(input.format)
        : input.format;
  const arrayLayerCount = Math.max(1, input.arrayLayerCount ?? 1);
  const canMipGen =
    input.generateMips === true &&
    input.dimension !== '3d' &&
    !isFloat32FormatCode(format) &&
    !isCompressedTextureFormat(format) &&
    format !== TEXTURE_FORMAT_DEPTH32_FLOAT &&
    format !== 14 &&
    format !== 15;
  const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const mipLevelCount = Math.max(1, (input.mipLevelCount ?? (canMipGen ? maxMips : 1)) | 0);
  const shouldGenerateMips = canMipGen && mipLevelCount > 1;
  const usage =
    GPU_TEX_TEXTURE_BINDING |
    GPU_TEX_COPY_DST |
    (shouldGenerateMips ? GPU_TEX_RENDER_ATTACHMENT : 0);
  const rawPayload = input.data ?? input.rgbaBytes;
  const payload =
    rawPayload === undefined
      ? undefined
      : rawPayload instanceof Uint8Array
        ? rawPayload
        : new Uint8Array(rawPayload.buffer, rawPayload.byteOffset, rawPayload.byteLength);
  return {
    width,
    height,
    format,
    arrayLayerCount,
    mipLevelCount,
    shouldGenerateMips,
    usage,
    payload,
  };
}

export function shadowMatricesEqual(
  prev: readonly Float32Array[],
  next: readonly Float32Array[],
  cascadeCount: number,
): boolean {
  for (let c = 0; c < cascadeCount; c++) {
    const a = prev[c] as Float32Array;
    const b = next[c] as Float32Array;
    for (let i = 0; i < 16; i++) {
      if (Math.abs((a[i] as number) - (b[i] as number)) > 1e-6) return false;
    }
  }
  return true;
}

function isMsaaSupportedColorFormat(format: GPUTextureFormat): boolean {
  return format !== 'rgba32float' && format !== 'rg32float' && format !== 'r32float';
}

export function resolveStandardSampleCount(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
  outputColorFormats: readonly GPUTextureFormat[],
): 1 | 4 {
  if (input.camera.sampleCount !== 4) return 1;
  if (!directTargetOutput) return 4;
  if (
    input.outputColorLayer !== undefined ||
    input.camera.clearColorOp === 'load' ||
    input.camera.clearDepthOp === 'load'
  ) {
    return 1;
  }
  return outputColorFormats.every(isMsaaSupportedColorFormat) ? 4 : 1;
}

/**
 * Authoritative LensFlare admission check matching `9f09ae2490~1:components/lens-flare.ts`
 * (`resolveLensFlare`): zero or non-positive intensity admits no LensFlare work.
 */
export function isActiveLensFlareInput(lensFlare: KernelStandardCameraInput['lensFlare']): boolean {
  return lensFlare !== undefined && Number.isFinite(lensFlare.intensity) && lensFlare.intensity > 0;
}

function resolveLensPostTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
): Pick<
  KernelStandardGraphTopology,
  | 'hasBarrelDistortion'
  | 'hasLensFlare'
  | 'lensFlareConsumerKind'
  | 'lensFlarePortable'
  | 'hasMotionBlur'
> {
  const mb = input.camera.motionBlur;
  const hasLensFlare = !directTargetOutput && isActiveLensFlareInput(input.camera.lensFlare);
  const lensFlarePortable = hasLensFlare && input.camera.lensFlare?.portable === true;
  const hasWhiteBalance =
    (input.camera.outputEffects?.temperature ?? 6504) !== 6504 ||
    (input.camera.outputEffects?.tint ?? 0) !== 0;
  const lensFlareConsumerKind: LensFlareConsumerKind = hasWhiteBalance
    ? 'white-balance'
    : lensFlarePortable
      ? 'portable'
      : 'grade';
  return {
    hasBarrelDistortion:
      !directTargetOutput &&
      Math.abs(
        input.camera.barrelDistortion?.strength ?? input.camera.barrelDistortionStrength ?? 0,
      ) > 1e-6,
    hasLensFlare,
    lensFlareConsumerKind,
    lensFlarePortable,
    hasMotionBlur:
      !directTargetOutput && mb !== undefined && mb.shutterAngle > 0 && mb.maxRadiusPixels > 0,
  };
}

type StandardTopologyBaseInput = {
  readonly hdrFormat: GPUTextureFormat;
  readonly outputFormat: GPUTextureFormat;
  readonly headless: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCompute?: boolean | undefined;
  readonly compositeOnly?: boolean | undefined;
  readonly hasShadowLight: boolean;
  readonly hasStaticShadowLayer?: boolean | undefined;
  readonly shadowAtlasDim: number;
  readonly shadowAtlasHeight: number;
  readonly primaryShadowTileDim: number;
  readonly bloomFormat?: GPUTextureFormat | undefined;
  readonly hasTransparent: boolean;
  readonly hasDebugLines: boolean;
  readonly hasUiOverlay: boolean;
  readonly directTargetOutput: boolean;
  readonly directNeedsPresentBlit?: boolean | undefined;
  readonly outputColorFormats: readonly GPUTextureFormat[];
  readonly hasExternalOutputTarget: boolean;
  readonly hasExternalDepthTarget: boolean;
  readonly hasBackgroundTexture: boolean;
  readonly hasStencil: boolean;
  readonly supportsDepth32FloatStencil8: boolean;
  readonly hasTransmission: boolean;
  readonly hasContactShadow: boolean;
  readonly hwrtDirectionalShadow?: boolean | undefined;
  readonly hasOpaqueDepthSnapshot: boolean;
  readonly hasOpaqueColorSnapshot: boolean;
  readonly hasSingleLayerMedium?: boolean | undefined;
  readonly waterUnderwater?: boolean | undefined;
  readonly hasForwardOnlyDeferred?: boolean | undefined;
  readonly hasFullDeferredContextY?: boolean | undefined;
  readonly forwardScreenShadow?:
    | { readonly format: 'r8unorm' | 'rgba8unorm'; readonly neutral: boolean }
    | undefined;
  readonly forwardPositionOnlyDepth?: boolean | undefined;
  readonly supportsHzbOcclusion?: boolean | undefined;
  readonly forwardScreenRoute?: 'none' | 'route-a' | 'route-b' | undefined;
  readonly hasTypedShadowArrays?: boolean | undefined;
  readonly csmArrayLayers?: number | undefined;
  readonly spotArrayLayers?: number | undefined;
  readonly pointCubeArrayLayers?: number | undefined;
  readonly supportsCubeArrayDepth?: boolean | undefined;
  readonly float16Filterable?: boolean | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly hasPlanarReflectionInline?: boolean | undefined;
};

function isDirectMergedPassBlockingFeature(
  f: KernelRenderFeature<KernelStandardPipelineFrame>,
): boolean {
  return (
    f.enabled !== false &&
    (f.stage === 'after-depth' ||
      f.stage === 'after-opaque' ||
      f.stage === 'before-medium' ||
      f.stage === 'before-transparent' ||
      f.stage === 'after-transparent' ||
      f.stage === 'scene')
  );
}

function isDirectOutputMergedPass(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return (
    base.directTargetOutput === true &&
    input.directOutput === true &&
    base.outputColorFormats.length <= 1 &&
    !base.hasExternalDepthTarget &&
    !base.hasTransmission &&
    !base.hasDebugLines &&
    !base.hasOpaqueDepthSnapshot &&
    !base.hasOpaqueColorSnapshot &&
    !features.some(isDirectMergedPassBlockingFeature)
  );
}

function isScreenDepthFeature(f: KernelRenderFeature<KernelStandardPipelineFrame>): boolean {
  return (
    f.enabled !== false &&
    (f.name.includes('decal') ||
      f.name.includes('gtao') ||
      f.name.includes('dof') ||
      f.name.includes('ssr') ||
      f.name.includes('volumetric') ||
      f.name.includes('fog') ||
      f.name.includes('atmosphere') ||
      f.name.includes('cloud') ||
      f.name.includes('water') ||
      f.name.includes('planar'))
  );
}

function resolveFeatureTopologyFlags(
  compositeOnly: boolean,
  directTargetOutput: boolean,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
) {
  const activeForScene = !compositeOnly && !directTargetOutput;
  const hasVelocityFeature =
    activeForScene &&
    features.some((f) => f.enabled !== false && f.name === FEATURE_SCENE_VELOCITY);
  const hasTemporalFeature =
    activeForScene &&
    features.some((f) => f.enabled !== false && (f.name.includes('tsr') || f.name.includes('taa')));
  const hasScreenDepthFeature = activeForScene && features.some(isScreenDepthFeature);
  const hasUnderwaterPostProcess =
    !directTargetOutput &&
    features.some((f) => f.enabled !== false && f.name === 'kernel.water-advanced');
  return {
    hasVelocityFeature,
    hasTemporalFeature,
    hasScreenDepthFeature,
    hasUnderwaterPostProcess,
  };
}

function resolveDeferredTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deferredPath: boolean,
  supportsCompute: boolean,
) {
  const deferredAo = deferredPath && input.deferredAo?.enabled === true;
  const deferredGtao = deferredAo && input.deferredAo?.method === 'gtao';
  const deferredGtaoSpatialFilter = deferredGtao
    ? input.deferredAo?.spatialFilter !== false
    : undefined;
  const deferredGtaoTemporalFilter = deferredGtao
    ? input.deferredAo?.temporalFilter !== false
    : undefined;
  const deferredGtaoDownsample = deferredGtao ? input.deferredAo?.downsample === true : undefined;
  const deferredGtaoUseNormals = deferredGtao ? input.deferredAo?.useNormals !== false : undefined;
  const deferredGtaoCompute = deferredGtao
    ? input.deferredAo?.execution === 'fragment'
      ? false
      : supportsCompute
    : undefined;
  const deferredSsr = deferredPath && input.deferredSsr?.enabled === true;
  const deferredSubsurface =
    deferredPath &&
    (features.some((f) => f.enabled !== false && f.name === 'kernel.subsurface-scatter') ||
      (input.compactGbuffer !== true && base.hasFullDeferredContextY === true));
  const hasForwardOnlyDeferred = deferredPath && base.hasForwardOnlyDeferred === true;
  const hasDeferredSceneData =
    hasForwardOnlyDeferred &&
    features.some((f) => f.enabled !== false && (f.name.includes('tsr') || f.name.includes('taa')));
  const deferredVisibleSurface = deferredPath && input.visibleSurface !== undefined;
  const deferredVisibleSurfaceTwoPhase = deferredVisibleSurface && input.geometryLane !== 'direct';
  return {
    deferredAo,
    deferredGtao,
    deferredGtaoSpatialFilter,
    deferredGtaoTemporalFilter,
    deferredGtaoDownsample,
    deferredGtaoUseNormals,
    deferredGtaoCompute,
    deferredSsr,
    deferredSubsurface,
    hasForwardOnlyDeferred,
    hasDeferredSceneData,
    deferredVisibleSurface,
    deferredVisibleSurfaceTwoPhase,
  };
}

function resolveOpaqueHzbTwoPhase(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  deferredPath: boolean,
  forwardPrepass: boolean,
  supportsCompute: boolean,
  sampleCount: 1 | 4,
  deferredVisibleSurface: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): boolean {
  return (
    !deferredVisibleSurface &&
    input.occlusionCulling === true &&
    input.geometryLane !== 'direct' &&
    base.supportsScene4Bgl &&
    supportsCompute &&
    base.supportsHzbOcclusion !== false &&
    !base.directTargetOutput &&
    !base.hasExternalDepthTarget &&
    sampleCount === 1 &&
    effectiveForwardScreenShadow === undefined &&
    (deferredPath || forwardPrepass)
  );
}

function resolveForwardPostTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  compositeOnly: boolean,
  deferredPath: boolean,
  forwardPrepass: boolean,
  sampleCount: 1 | 4,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
) {
  const forwardPostBase =
    forwardPrepass &&
    !compositeOnly &&
    !base.directTargetOutput &&
    !deferredPath &&
    effectiveForwardScreenShadow === undefined;
  const forwardFullDepthSsao = forwardPostBase && input.forwardFullDepthSsao?.enabled === true;
  const aoEnabled = forwardPostBase && !forwardFullDepthSsao && input.camera.ao?.enabled === true;
  const forwardInlineSsr = forwardPostBase && input.forwardInlineSsr?.enabled === true;
  // Retire legacy Forward `mrtGBuffer` SSR: never enable MRT GBuffer for Forward SSR.
  const mrtGBuffer =
    forwardPostBase &&
    !forwardInlineSsr &&
    sampleCount === 1 &&
    base.supportsScene4Bgl &&
    input.mrtGBuffer === true;
  const compactGbuffer = (mrtGBuffer || deferredPath) && input.compactGbuffer === true;
  const compactGbufferChannels =
    deferredPath && compactGbuffer && input.compactGbufferChannels === true;
  const rawLensTopo = resolveLensPostTopology(input, base.directTargetOutput);
  // On 4x MSAA with `forwardPrepass: false`, motion blur has no resolved depth source so drop it.
  const lensTopo =
    !forwardPrepass && sampleCount === 4 && rawLensTopo.hasMotionBlur === true
      ? { ...rawLensTopo, hasMotionBlur: false }
      : rawLensTopo;
  return {
    forwardFullDepthSsao,
    aoEnabled,
    mrtGBuffer,
    compactGbuffer,
    compactGbufferChannels,
    forwardInlineSsr,
    lensTopo,
  };
}

function isScreenDepthRequiredForForward(params: {
  readonly aoEnabled: boolean;
  readonly forwardFullDepthSsao: boolean;
  readonly effectiveHasContactShadow: boolean;
  readonly hasForwardScreenShadow: boolean;
  readonly hasOpaqueDepthSnapshot: boolean;
  readonly hasMotionBlur: boolean;
  readonly hasScreenDepthFeature: boolean;
  readonly sampleCount: 1 | 4;
  readonly hasDebugLines: boolean;
  readonly hasVelocityFeature: boolean;
  readonly msaaTemporal: boolean;
}): boolean {
  return (
    params.aoEnabled ||
    params.forwardFullDepthSsao ||
    params.effectiveHasContactShadow ||
    params.hasForwardScreenShadow ||
    params.hasOpaqueDepthSnapshot ||
    params.hasMotionBlur ||
    params.hasScreenDepthFeature ||
    (params.sampleCount === 4 && params.hasDebugLines) ||
    (params.hasVelocityFeature && !params.msaaTemporal)
  );
}

function resolvePrepassMode(params: {
  readonly forwardDepthEligible: boolean;
  readonly sampleCount: 1 | 4;
  readonly supportsScene4Bgl: boolean;
  readonly forwardPositionOnlyDepth: boolean | undefined;
  readonly hasForwardScreenShadow: boolean;
  readonly effectiveHasContactShadow: boolean;
  readonly forwardFullDepthSsao: boolean;
  readonly forwardInlineSsr: boolean;
  readonly hasVelocityFeature: boolean;
  readonly opaqueHzbTwoPhase: boolean;
  readonly msaaTemporal: boolean;
  readonly screenDepthRequired: boolean;
  readonly centerDepthRequired: boolean;
}): KernelStandardPrepassMode {
  if (!params.forwardDepthEligible) return 'none';
  if (params.sampleCount === 1) {
    const wantsSingleSamplePrepass =
      params.hasForwardScreenShadow ||
      params.effectiveHasContactShadow ||
      params.forwardFullDepthSsao ||
      params.forwardInlineSsr ||
      params.hasVelocityFeature ||
      params.opaqueHzbTwoPhase ||
      (params.supportsScene4Bgl && params.forwardPositionOnlyDepth !== false);
    return wantsSingleSamplePrepass ? 'single-sample' : 'none';
  }
  if (!params.supportsScene4Bgl && !params.msaaTemporal && params.centerDepthRequired) {
    return 'msaa-center-only';
  }
  if (
    params.supportsScene4Bgl &&
    (params.msaaTemporal ||
      params.screenDepthRequired ||
      params.forwardInlineSsr ||
      params.forwardPositionOnlyDepth !== false)
  ) {
    return 'msaa-native';
  }
  return 'none';
}

function resolvePrepassTopology(params: {
  readonly compositeOnly: boolean;
  readonly directTargetOutput: boolean;
  readonly deferredPath: boolean;
  readonly forwardPrepass: boolean;
  readonly hasExternalDepthTarget: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCompute: boolean;
  readonly forwardPositionOnlyDepth: boolean | undefined;
  readonly sampleCount: 1 | 4;
  readonly hasVelocityFeature: boolean;
  readonly hasTemporalFeature: boolean;
  readonly hasScreenDepthFeature: boolean;
  readonly hasMotionBlur: boolean;
  readonly aoEnabled: boolean;
  readonly forwardFullDepthSsao: boolean;
  readonly forwardInlineSsr: boolean;
  readonly effectiveHasContactShadow: boolean;
  readonly hasForwardScreenShadow: boolean;
  readonly hasOpaqueDepthSnapshot: boolean;
  readonly hasDebugLines: boolean;
  readonly opaqueHzbTwoPhase: boolean;
}) {
  const forwardDepthEligible =
    !params.compositeOnly &&
    !params.directTargetOutput &&
    !params.deferredPath &&
    params.forwardPrepass &&
    !params.hasExternalDepthTarget;
  const msaaTemporal =
    forwardDepthEligible &&
    params.sampleCount === 4 &&
    params.supportsScene4Bgl &&
    (params.hasTemporalFeature || params.hasMotionBlur);
  const screenDepthRequired = isScreenDepthRequiredForForward({
    aoEnabled: params.aoEnabled,
    forwardFullDepthSsao: params.forwardFullDepthSsao,
    effectiveHasContactShadow: params.effectiveHasContactShadow,
    hasForwardScreenShadow: params.hasForwardScreenShadow,
    hasOpaqueDepthSnapshot: params.hasOpaqueDepthSnapshot,
    hasMotionBlur: params.hasMotionBlur,
    hasScreenDepthFeature: params.hasScreenDepthFeature,
    sampleCount: params.sampleCount,
    hasDebugLines: params.hasDebugLines,
    hasVelocityFeature: params.hasVelocityFeature,
    msaaTemporal,
  });
  const centerDepthRequired =
    screenDepthRequired || params.forwardInlineSsr || params.hasVelocityFeature;
  const prepassMode = resolvePrepassMode({
    forwardDepthEligible,
    sampleCount: params.sampleCount,
    supportsScene4Bgl: params.supportsScene4Bgl,
    forwardPositionOnlyDepth: params.forwardPositionOnlyDepth,
    hasForwardScreenShadow: params.hasForwardScreenShadow,
    effectiveHasContactShadow: params.effectiveHasContactShadow,
    forwardFullDepthSsao: params.forwardFullDepthSsao,
    forwardInlineSsr: params.forwardInlineSsr,
    hasVelocityFeature: params.hasVelocityFeature,
    opaqueHzbTwoPhase: params.opaqueHzbTwoPhase,
    msaaTemporal,
    screenDepthRequired,
    centerDepthRequired,
  });
  const needsMsaaDepthResolve =
    prepassMode === 'msaa-native' &&
    (screenDepthRequired ||
      msaaTemporal ||
      (!params.supportsCompute && (params.aoEnabled || params.forwardInlineSsr)));
  const hasLabeledSceneDepth =
    prepassMode === 'single-sample' && !params.hasExternalDepthTarget && params.hasVelocityFeature;
  const forwardPrepassDepth = prepassMode !== 'none';
  return {
    msaaTemporal,
    prepassMode,
    needsMsaaDepthResolve,
    hasLabeledSceneDepth,
    forwardPrepassDepth,
  };
}

function topologyPostVariantKey(topology: KernelStandardGraphTopology): string {
  const gtaoDownsample =
    topology.deferredGtao === true ? (topology.deferredGtaoDownsample ?? 0) : 0;
  const lensFlare =
    topology.hasLensFlare === true ? (topology.lensFlareConsumerKind ?? 'grade') : '';
  return `${gtaoDownsample}:${topology.forwardScreenShadow?.format ?? ''}:${lensFlare}`;
}

function topologyShadowArrayKey(topology: KernelStandardGraphTopology): string {
  return `${topology.csmArrayLayers ?? 0}:${topology.spotArrayLayers ?? 0}:${topology.pointCubeArrayLayers ?? 0}`;
}

function formatTopologyKeyString(
  topology: KernelStandardGraphTopology,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): string {
  const b0 =
    Number(topology.headless === true) |
    (Number(topology.compositeOnly === true) << 1) |
    (Number(topology.supportsCompute === true) << 2) |
    (Number(topology.forwardPrepass === true) << 3) |
    (Number(topology.msaaTemporal === true) << 4) |
    (Number(topology.needsMsaaDepthResolve === true) << 5) |
    (Number(topology.hasVelocityFeature === true) << 6) |
    (Number(base.hasExternalOutputTarget) << 7) |
    (Number(base.directTargetOutput) << 8) |
    (Number(topology.directOutputMergedPass === true) << 9) |
    (Number(topology.directNeedsPresentBlit === true) << 10) |
    (Number(base.hasExternalDepthTarget) << 11) |
    (Number(base.hasBackgroundTexture) << 12) |
    (Number(base.hasStencil) << 13) |
    (Number(base.supportsDepth32FloatStencil8) << 14) |
    (Number(base.hasTransmission) << 15) |
    (Number(topology.hasContactShadow === true) << 16) |
    (Number(base.hasOpaqueDepthSnapshot) << 17) |
    (Number(base.hasOpaqueColorSnapshot) << 18) |
    (Number(topology.supportsScene4Bgl) << 19) |
    (Number(topology.hasShadowLight) << 20) |
    (Number(topology.hasShadowLight && base.hasStaticShadowLayer === true) << 21) |
    (Number(topology.bloomPrefilter === true) << 22) |
    (Number(topology.hasSkybox) << 23) |
    (Number(topology.hasTransparent) << 24) |
    (Number(topology.aoEnabled === true) << 25) |
    (Number(topology.mrtGBuffer === true) << 26) |
    (Number(topology.compactGbuffer === true) << 27) |
    (Number(topology.compactGbufferChannels === true) << 28) |
    (Number(topology.deferredPath === true) << 29) |
    (Number(topology.deferredAo === true) << 30);
  const b1 =
    Number(topology.deferredGtao === true) |
    (Number(topology.deferredSsr === true) << 1) |
    (Number(topology.forwardPrepassDepth === true) << 2) |
    (Number(topology.forwardInlineSsr === true) << 3) |
    (Number(topology.forwardFullDepthSsao === true) << 4) |
    (Number(topology.deferredSubsurface === true) << 5) |
    (Number(topology.hasForwardOnlyDeferred === true) << 6) |
    (Number(topology.hasDeferredSceneData === true) << 7) |
    (Number(topology.hasLabeledSceneDepth === true) << 8) |
    (Number(topology.deferredVisibleSurface === true) << 9) |
    (Number(topology.deferredVisibleSurfaceTwoPhase === true) << 10) |
    (Number(topology.opaqueHzbTwoPhase === true) << 11) |
    (Number(topology.hasWaterSlw === true) << 12) |
    (Number(base.hasSingleLayerMedium === true) << 13) |
    (Number(base.waterUnderwater === true) << 14) |
    (Number(topology.hasUnderwaterPostProcess === true) << 15) |
    (Number(base.forwardPositionOnlyDepth !== false) << 16) |
    (Number(topology.bloomEnabled) << 17) |
    (Number(topology.fxaaEnabled) << 18) |
    (Number(topology.hasBarrelDistortion === true) << 21) |
    (Number(topology.hasMotionBlur === true) << 22) |
    (Number(topology.hasDebugLines) << 23) |
    (Number(topology.hasUiOverlay) << 24) |
    (Number(topology.hasReadback) << 25) |
    (Number(topology.hasLdrReadback === true) << 26) |
    (Number(topology.outputDither !== false) << 27) |
    (Number(topology.premultipliedAlpha === true) << 28) |
    (Number(topology.hasColorLut === true) << 29) |
    (Number(topology.hasOpaqueFog === true) << 30);
  const b2 =
    Number(topology.unfoggedOpaque === true) |
    (Number(topology.oitEnabled === true) << 1) |
    (Number(topology.hasPartialViewport === true) << 2) |
    (Number(topology.hasTypedShadowArrays === true) << 3) |
    (Number(topology.supportsCubeArrayDepth !== false) << 4) |
    (Number(topology.float16Filterable !== false) << 5) |
    (Number(topology.r16floatRenderable !== false) << 6) |
    (Number(topology.rg16floatRenderable !== false) << 7) |
    (Number(topology.rgba16floatRenderable !== false) << 8) |
    (Number(topology.supportsStorageTexture !== false) << 9) |
    (Number(topology.hasPlanarReflectionInline === true) << 10) |
    (topology.deferredGtao === true
      ? (Number(topology.deferredGtaoSpatialFilter) << 11) |
        (Number(topology.deferredGtaoTemporalFilter) << 12) |
        (Number(topology.deferredGtaoUseNormals) << 13) |
        (Number(topology.deferredGtaoCompute) << 14)
      : 0) |
    (Number(topology.hasLensFlare === true && topology.lensFlarePortable === true) << 15) |
    (Number(topology.forwardScreenShadow?.neutral === true) << 16) |
    (Number(topology.hwrtDirectionalShadow === true) << 17);
  const outFmts =
    base.outputColorFormats.length === 0
      ? ''
      : base.outputColorFormats.length === 1
        ? base.outputColorFormats[0]
        : base.outputColorFormats.join('+');
  const rbFmts =
    topology.extraReadbackFormats === undefined || topology.extraReadbackFormats.length === 0
      ? ''
      : topology.extraReadbackFormats.length === 1
        ? topology.extraReadbackFormats[0]
        : topology.extraReadbackFormats.join(',');
  return `${topology.hdrFormat}:${topology.outputFormat}:${topology.prepassMode}:${outFmts}:${topology.bloomFormat ?? topology.hdrFormat}:${topology.sampleCount}:${topology.hzbMipCount}:${topology.renderScale ?? 1}:${topology.snapshotCopyCount ?? 0}:${rbFmts}:${topologyPostVariantKey(topology)}:${topology.outputContract ?? 'v2'}:${topology.outputColorSpace ?? 'srgb'}:${topology.bloomQuality ?? 5}:${topology.forwardScreenRoute ?? 'none'}:${topologyShadowArrayKey(topology)}:${b0}:${b1}:${b2}:${encodeFeatureTopologyKey(features)}`;
}

function resolveForwardScreenRouteTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  activeScene: boolean,
  deferredPath: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): 'none' | 'route-a' | 'route-b' {
  if (effectiveForwardScreenShadow !== undefined) return 'route-a';
  if (base.hwrtDirectionalShadow === true) return 'none';
  const allowRouteB =
    activeScene && !deferredPath && !base.hasExternalDepthTarget && input.forwardPrepass !== false;
  if (
    allowRouteB &&
    (base.forwardScreenRoute === 'route-b' || input.forwardScreenRoute === 'route-b')
  ) {
    return 'route-b';
  }
  return 'none';
}

function resolveWaveBcdOutputFlags(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): Partial<KernelStandardGraphTopology> {
  const bloomQuality = resolveBloomQualityLevel(
    input.camera.bloom?.quality ?? input.camera.bloomQuality,
  );
  const lutId = input.camera.colorLutTextureId;
  const hasColorLut =
    lutId !== undefined && lutId > 0 && (input.camera.outputEffects?.colorLutStrength ?? 1) > 0;
  const premultipliedAlpha = resolveOutputPremultipliedAlpha(
    input.camera,
    input.premultipliedAlpha,
  );
  const rawMipBias = input.surfaceMipBias ?? input.camera.surfaceMipBias;
  const hasPartialViewport =
    input.camera.scissor !== undefined || input.camera.viewport !== undefined;
  return {
    outputDither: input.outputDither ?? input.camera.outputDither ?? true,
    outputContract: input.outputContract ?? input.camera.outputContract ?? 'standard-output-v2',
    outputColorSpace: input.camera.outputColorSpace ?? 'srgb',
    ...(premultipliedAlpha ? { premultipliedAlpha: true } : {}),
    ...(hasColorLut ? { hasColorLut: true } : {}),
    bloomQuality,
    ...(hasPartialViewport ? { hasPartialViewport: true } : {}),
    ...(rawMipBias !== undefined && Number.isFinite(rawMipBias)
      ? { surfaceMipBias: rawMipBias }
      : {}),
  };
}

function resolveWaveBcdTopologyExtras(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  compositeOnly: boolean,
  deferredPath: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): Partial<KernelStandardGraphTopology> {
  const aerialAtmoFeature = features.find(
    (f) => f.name === `${ATMOSPHERE_SKY_FEATURE_NAME}.aerial`,
  );
  const hasFullAtmoFeature =
    features.some((f) => f.enabled !== false && f.name === ATMOSPHERE_SKY_FEATURE_NAME) &&
    (aerialAtmoFeature === undefined || aerialAtmoFeature.enabled !== false);
  const activeScene = !compositeOnly && !base.directTargetOutput;
  const hasAnalyticFog = input.fog !== undefined && input.fog.mode !== 'none';
  // Authoritative 9f09ae2490~1 (standard-forward-lane.ts:715-722):
  // Forward without full Atmosphere computes analytic fog inline inside standard-forward-opaque
  // (`apply_view_fog` / `mat_flags & 64u`); external opaque fog runs only when full Atmosphere
  // is active (`atmosphere !== undefined && !backgroundOnly`) or on Deferred with analytic fog.
  const hasOpaqueFog = activeScene && (hasFullAtmoFeature || (deferredPath && hasAnalyticFog));
  const unfoggedOpaque = hasOpaqueFog && !deferredPath && input.unfoggedOpaque === true;
  const forwardScreenRoute = resolveForwardScreenRouteTopology(
    input,
    base,
    activeScene,
    deferredPath,
    effectiveForwardScreenShadow,
  );
  return {
    ...resolveWaveBcdOutputFlags(input),
    ...(forwardScreenRoute !== 'none' ? { forwardScreenRoute } : {}),
    ...(hasOpaqueFog ? { hasOpaqueFog: true } : {}),
    ...(unfoggedOpaque ? { unfoggedOpaque: true } : {}),
    ...(activeScene && input.oitEnabled === true ? { oitEnabled: true } : {}),
  };
}

function resolveEffectiveForwardShadowTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  compositeOnly: boolean,
  deferredPath: boolean,
  forwardPrepass: boolean,
  supportsCompute: boolean,
  base: StandardTopologyBaseInput,
): {
  readonly effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'];
  readonly effectiveHasContactShadow: boolean;
  readonly hwrtDirectionalShadow: true | undefined;
} {
  if (compositeOnly) {
    return {
      effectiveForwardScreenShadow: undefined,
      effectiveHasContactShadow: false,
      hwrtDirectionalShadow: undefined,
    };
  }
  const canForwardDepth = !base.hasExternalDepthTarget && forwardPrepass;
  const effectiveForwardScreenShadow = canForwardDepth ? base.forwardScreenShadow : undefined;
  const baseEffectiveContactShadow = deferredPath
    ? base.hasContactShadow
    : canForwardDepth && base.hasContactShadow;
  const hwrtOn = resolveHwrtDirectionalShadowTopology(
    input,
    base,
    compositeOnly,
    deferredPath,
    forwardPrepass,
    supportsCompute,
    effectiveForwardScreenShadow,
  );
  return {
    effectiveForwardScreenShadow,
    effectiveHasContactShadow: baseEffectiveContactShadow || hwrtOn,
    hwrtDirectionalShadow: hwrtOn ? true : undefined,
  };
}

function resolveHwrtDirectionalShadowTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  compositeOnly: boolean,
  deferredPath: boolean,
  forwardPrepass: boolean,
  supportsCompute: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): boolean {
  if (
    compositeOnly ||
    base.directTargetOutput ||
    base.hasExternalDepthTarget ||
    !base.supportsScene4Bgl ||
    !supportsCompute ||
    base.supportsStorageTexture === false ||
    !base.hasShadowLight ||
    base.hwrtDirectionalShadow !== true ||
    effectiveForwardScreenShadow !== undefined ||
    (!deferredPath && !forwardPrepass)
  ) {
    return false;
  }
  const vsm = input.virtualShadowMap;
  if (vsm === true) return false;
  if (typeof vsm === 'object' && vsm !== null && vsm.enabled !== false) return false;
  return true;
}

export function buildStandardTopologyKey(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): { readonly topology: KernelStandardGraphTopology; readonly topoKey: string } {
  const compositeOnly = base.compositeOnly === true || input.compositeOnly === true;
  const supportsCompute = base.supportsCompute ?? base.supportsScene4Bgl;
  const forwardPrepass = input.forwardPrepass !== false;
  const rawSampleCount = resolveStandardSampleCount(
    input,
    base.directTargetOutput,
    base.outputColorFormats,
  );
  const directOutputMergedPass = isDirectOutputMergedPass(input, base, features);
  const deferredPath =
    !base.directTargetOutput && base.supportsScene4Bgl && input.deferredPath === true;
  // Standard Deferred uses single-sample GBuffer attachments (1x); Forward preserves 4x MSAA on
  // all backends (WebGL2 uses Case 3b `msaa-center-only` 1x depth prepass when needed instead of
  // downgrading main MSAA).
  const sampleCount: 1 | 4 = deferredPath ? 1 : rawSampleCount;
  const deferred = resolveDeferredTopology(input, base, features, deferredPath, supportsCompute);
  const featureFlags = resolveFeatureTopologyFlags(
    compositeOnly,
    base.directTargetOutput,
    features,
  );
  const { effectiveForwardScreenShadow, effectiveHasContactShadow, hwrtDirectionalShadow } =
    resolveEffectiveForwardShadowTopology(
      input,
      compositeOnly,
      deferredPath,
      forwardPrepass,
      supportsCompute,
      base,
    );
  const opaqueHzbTwoPhase = resolveOpaqueHzbTwoPhase(
    input,
    base,
    deferredPath,
    forwardPrepass,
    supportsCompute,
    sampleCount,
    deferred.deferredVisibleSurface,
    effectiveForwardScreenShadow,
  );
  const hasWaterSlw = !base.directTargetOutput && input.hasWaterSlw === true;
  const forwardPost = resolveForwardPostTopology(
    input,
    base,
    compositeOnly,
    deferredPath,
    forwardPrepass,
    sampleCount,
    effectiveForwardScreenShadow,
  );
  const prepass = resolvePrepassTopology({
    compositeOnly,
    directTargetOutput: base.directTargetOutput,
    deferredPath,
    forwardPrepass,
    hasExternalDepthTarget: base.hasExternalDepthTarget,
    supportsScene4Bgl: base.supportsScene4Bgl,
    supportsCompute,
    forwardPositionOnlyDepth: base.forwardPositionOnlyDepth,
    sampleCount,
    hasVelocityFeature: featureFlags.hasVelocityFeature,
    hasTemporalFeature: featureFlags.hasTemporalFeature,
    hasScreenDepthFeature: featureFlags.hasScreenDepthFeature,
    hasMotionBlur: forwardPost.lensTopo.hasMotionBlur === true,
    aoEnabled: forwardPost.aoEnabled,
    forwardFullDepthSsao: forwardPost.forwardFullDepthSsao,
    forwardInlineSsr: forwardPost.forwardInlineSsr,
    effectiveHasContactShadow,
    hasForwardScreenShadow: effectiveForwardScreenShadow !== undefined,
    hasOpaqueDepthSnapshot: base.hasOpaqueDepthSnapshot,
    hasDebugLines: base.hasDebugLines,
    opaqueHzbTwoPhase,
  });
  const renderScale =
    (!base.directTargetOutput || !base.hasExternalOutputTarget) &&
    input.renderScale !== undefined &&
    input.renderScale < 0.999
      ? Math.max(0.5, Math.min(1, Math.round(input.renderScale * 100) / 100))
      : undefined;
  const scaleFactor = renderScale ?? 1;
  const scaledW = Math.max(1, Math.round(input.width * scaleFactor));
  const scaledH = Math.max(1, Math.round(input.height * scaleFactor));
  const hzbMipCount = forwardPost.forwardInlineSsr
    ? Math.max(1, Math.floor(Math.log2(Math.max(scaledW, scaledH))) + 1)
    : 0;
  const topology: KernelStandardGraphTopology = {
    ...base,
    supportsCompute,
    compositeOnly,
    hasContactShadow: effectiveHasContactShadow,
    hwrtDirectionalShadow,
    directOutputMergedPass,
    forwardPrepass,
    prepassMode: prepass.prepassMode,
    msaaTemporal: prepass.msaaTemporal,
    needsMsaaDepthResolve: prepass.needsMsaaDepthResolve,
    hasVelocityFeature: featureFlags.hasVelocityFeature,
    hasSkybox: input.skybox !== undefined,
    sampleCount,
    aoEnabled: forwardPost.aoEnabled,
    mrtGBuffer: forwardPost.mrtGBuffer,
    compactGbuffer: forwardPost.compactGbuffer,
    ...(forwardPost.compactGbufferChannels ? { compactGbufferChannels: true } : {}),
    deferredPath,
    ...buildDeferredGtaoTopologyOptions(deferred),
    forwardPrepassDepth: prepass.forwardPrepassDepth,
    forwardInlineSsr: forwardPost.forwardInlineSsr,
    forwardFullDepthSsao: forwardPost.forwardFullDepthSsao,
    hzbMipCount,
    ...(prepass.hasLabeledSceneDepth ? { hasLabeledSceneDepth: true } : {}),
    ...(opaqueHzbTwoPhase ? { opaqueHzbTwoPhase: true } : {}),
    forwardScreenShadow: effectiveForwardScreenShadow,
    ...(hasWaterSlw ? { hasWaterSlw: true } : {}),
    ...(featureFlags.hasUnderwaterPostProcess ? { hasUnderwaterPostProcess: true } : {}),
    ...(base.forwardPositionOnlyDepth === undefined
      ? {}
      : { forwardPositionOnlyDepth: base.forwardPositionOnlyDepth }),
    ...(renderScale === undefined ? {} : { renderScale }),
    ...buildBloomAndReadbackTopologyOptions(input, base, forwardPost.lensTopo),
    ...resolveWaveBcdTopologyExtras(
      input,
      base,
      features,
      compositeOnly,
      deferredPath,
      effectiveForwardScreenShadow,
    ),
  };
  return { topology, topoKey: formatTopologyKeyString(topology, base, features) };
}

function buildDeferredGtaoTopologyOptions(deferred: ReturnType<typeof resolveDeferredTopology>) {
  return {
    deferredAo: deferred.deferredAo,
    ...(deferred.deferredGtao ? { deferredGtao: true } : {}),
    ...(deferred.deferredGtaoSpatialFilter === undefined
      ? {}
      : { deferredGtaoSpatialFilter: deferred.deferredGtaoSpatialFilter }),
    ...(deferred.deferredGtaoTemporalFilter === undefined
      ? {}
      : { deferredGtaoTemporalFilter: deferred.deferredGtaoTemporalFilter }),
    ...(deferred.deferredGtaoDownsample === undefined
      ? {}
      : { deferredGtaoDownsample: deferred.deferredGtaoDownsample }),
    ...(deferred.deferredGtaoUseNormals === undefined
      ? {}
      : { deferredGtaoUseNormals: deferred.deferredGtaoUseNormals }),
    ...(deferred.deferredGtaoCompute === undefined
      ? {}
      : { deferredGtaoCompute: deferred.deferredGtaoCompute }),
    deferredSsr: deferred.deferredSsr,
    ...(deferred.deferredSubsurface ? { deferredSubsurface: true } : {}),
    ...(deferred.hasForwardOnlyDeferred ? { hasForwardOnlyDeferred: true } : {}),
    ...(deferred.hasDeferredSceneData ? { hasDeferredSceneData: true } : {}),
    deferredVisibleSurface: deferred.deferredVisibleSurface,
    deferredVisibleSurfaceTwoPhase: deferred.deferredVisibleSurfaceTwoPhase,
  };
}

function buildBloomAndReadbackTopologyOptions(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  lensTopo: ReturnType<typeof resolveForwardPostTopology>['lensTopo'],
) {
  return {
    bloomEnabled: !base.directTargetOutput && input.camera.bloom?.enabled === true,
    bloomPrefilter: (input.camera.bloom?.threshold ?? 1.0) >= 0,
    ...(base.bloomFormat === undefined ? {} : { bloomFormat: base.bloomFormat }),
    fxaaEnabled: !base.directTargetOutput && input.camera.fxaa === true,
    ...lensTopo,
    surfaceWidth: input.width,
    surfaceHeight: input.height,
    hasReadback: input.readbackTicketId !== undefined,
    hasHdrReadback: input.hdrReadbackTicketId !== undefined,
    hasLdrReadback: input.ldrReadbackTicketId !== undefined,
    snapshotCopyCount: input.snapshotCopies?.length ?? 0,
    extraReadbackFormats: input.extraReadbacks?.map((r) => r.format),
  };
}

export const SPOT_SHADOW_LIGHTS_FLOAT_OFFSET = 188;
export const SPOT_SHADOW_VP_FLOAT_OFFSET = 196;
export const SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET = 324;

export function packSpotShadowUniforms(
  f: Float32Array,
  spotShadows: readonly KernelStandardSpotShadowState[] | undefined,
  activeCascadeVps: readonly Float32Array[] | undefined,
  atlasCols: number,
  atlasRows: number,
): void {
  const cSafe = Math.max(1, atlasCols);
  const rSafe = Math.max(1, atlasRows);
  const wScale = 1 / cSafe;
  const hScale = 1 / rSafe;
  const i32 = getCachedBufferI32View(f);
  for (let s = 0; s < MAX_SPOT_SHADOW_SLOTS; s++) {
    i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + s] = -1;
    const vpBase = SPOT_SHADOW_VP_FLOAT_OFFSET + s * 16;
    f[vpBase] = 1;
    f[vpBase + 5] = 1;
    f[vpBase + 10] = 1;
    f[vpBase + 15] = 1;
  }
  if (spotShadows === undefined) return;
  for (let i = 0; i < spotShadows.length; i++) {
    const ss = spotShadows[i] as KernelStandardSpotShadowState;
    if (ss.localSlot < 0 || ss.localSlot >= MAX_SPOT_SHADOW_SLOTS) continue;
    i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + ss.localSlot] = ss.lightIndex | 0;
    const vpBase = SPOT_SHADOW_VP_FLOAT_OFFSET + ss.localSlot * 16;
    const vp = activeCascadeVps?.[ss.atlasSlot];
    if (vp !== undefined) {
      f.set(vp.subarray(0, 16), vpBase);
    }
    const rectBase = SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + ss.localSlot * 4;
    f[rectBase] = (ss.atlasSlot % cSafe) * wScale;
    f[rectBase + 1] = Math.floor(ss.atlasSlot / cSafe) * hScale;
    f[rectBase + 2] = wScale;
    f[rectBase + 3] = hScale;
  }
}
export function encodeStandardViewRenderFlags(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  shadowLight: KernelStandardLightInput | undefined,
  hasContactShadow = false,
  isMsaa = false,
  temporalActive = false,
  temporalFrameIndex = 0,
  externalOpaqueFog = false,
  solarTransmittance = false,
): number {
  const filterCode =
    shadowLight?.shadowFilter !== undefined && Number.isFinite(shadowLight.shadowFilter)
      ? Math.max(0, Math.min(15, Math.round(shadowLight.shadowFilter)))
      : 0;
  let flags = filterCode;
  if (shadowLight?.shadowBiasMode === 'constant') flags |= 16;
  if (input.camera.fogStartsAtMirror === true) flags |= 32;
  if (hasContactShadow) flags |= 64;
  if (isMsaa) flags |= 128;
  if (input.skylight?.irradianceOnly === true) flags |= 256;
  if (temporalActive) flags |= 512;
  if (input.compactGbuffer === true) flags |= 1024;
  if (input.projectedDirectionalShadow === true) flags |= 2048;
  if (
    input.deferredPath === true &&
    input.compactGbuffer === true &&
    input.compactGbufferChannels !== true
  ) {
    flags |= 4096;
  }
  if (externalOpaqueFog) flags |= KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG;
  if (solarTransmittance) flags |= KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE;
  if (isCameraProjOrtho(input.camera.proj) || input.camera.projection === 'orthographic') {
    flags |= KERNEL_VIEW_FLAG_IS_ORTHO;
  }
  flags |= (temporalFrameIndex & 0xffff) << 16;
  return flags >>> 0;
}

export const BACKGROUND_CUBE_UBO_FLOATS = 36;

export function encodeDirectOutputClearColor(
  color: readonly [number, number, number, number],
  exposure: number,
  tonemapCode: number,
  encodeSrgb: boolean,
): readonly [number, number, number, number] {
  const exp =
    tonemapCode === TONEMAP_SHADER_MODE.none ? 1 : Number.isFinite(exposure) ? exposure : 1;
  const rx = Math.max(0, color[0] * exp);
  const ry = Math.max(0, color[1] * exp);
  const rz = Math.max(0, color[2] * exp);
  let lr = rx;
  let lg = ry;
  let lb = rz;
  if (
    tonemapCode === TONEMAP_SHADER_MODE.acesFilmic ||
    tonemapCode === TONEMAP_SHADER_MODE.ueFilmic
  ) {
    // Exact ACESFilmicToneMapping matching tone-mapping.wgsl
    const sx = rx / 0.6;
    const sy = ry / 0.6;
    const sz = rz / 0.6;
    const ax = 0.59719 * sx + 0.35458 * sy + 0.04823 * sz;
    const ay = 0.076 * sx + 0.90834 * sy + 0.01566 * sz;
    const az = 0.0284 * sx + 0.13383 * sy + 0.83777 * sz;
    const fit = (v: number) =>
      (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
    const fx = fit(ax);
    const fy = fit(ay);
    const fz = fit(az);
    lr = Math.min(1, Math.max(0, 1.60475 * fx - 0.53108 * fy - 0.07367 * fz));
    lg = Math.min(1, Math.max(0, -0.10208 * fx + 1.10813 * fy - 0.00605 * fz));
    lb = Math.min(1, Math.max(0, -0.00327 * fx - 0.07276 * fy + 1.07602 * fz));
  } else if (tonemapCode === TONEMAP_SHADER_MODE.agx) {
    const r2020x = 0.6274 * rx + 0.3293 * ry + 0.0433 * rz;
    const r2020y = 0.0691 * rx + 0.9195 * ry + 0.0113 * rz;
    const r2020z = 0.0164 * rx + 0.088 * ry + 0.8956 * rz;
    const agxPoly = (vIn: number) => {
      const v = Math.min(
        1,
        Math.max(0, (Math.log2(Math.max(vIn, 1e-10)) + 12.47393) / (4.026069 + 12.47393)),
      );
      const v2 = v * v;
      const v4 = v2 * v2;
      return (
        15.5 * v4 * v2 -
        40.14 * v4 * v +
        31.96 * v4 -
        6.868 * v2 * v +
        0.4298 * v2 +
        0.1191 * v -
        0.00232
      );
    };
    const px = agxPoly(0.8566271533 * r2020x + 0.0951212405 * r2020y + 0.0482516061 * r2020z);
    const py = agxPoly(0.1373189729 * r2020x + 0.7612419906 * r2020y + 0.1014390365 * r2020z);
    const pz = agxPoly(0.111898213 * r2020x + 0.0767994186 * r2020y + 0.8113023684 * r2020z);
    const ox = Math.max(0, 1.1271005818 * px - 0.1106066431 * py - 0.0164939387 * pz) ** 2.2;
    const oy = Math.max(0, -0.1413297635 * px + 1.1578237022 * py - 0.0164939387 * pz) ** 2.2;
    const oz = Math.max(0, -0.1413297635 * px - 0.1106066431 * py + 1.2519364066 * pz) ** 2.2;
    lr = Math.min(1, Math.max(0, 1.6605 * ox - 0.5876 * oy - 0.0728 * oz));
    lg = Math.min(1, Math.max(0, -0.1246 * ox + 1.1329 * oy - 0.0083 * oz));
    lb = Math.min(1, Math.max(0, -0.0182 * ox - 0.1006 * oy + 1.1187 * oz));
  } else if (tonemapCode === TONEMAP_SHADER_MODE.reinhard) {
    lr = rx / (1 + rx);
    lg = ry / (1 + ry);
    lb = rz / (1 + rz);
  } else if (tonemapCode === TONEMAP_SHADER_MODE.neutral) {
    const startC = 0.76;
    const xMin = Math.min(rx, ry, rz);
    const off = xMin < 0.08 ? xMin - 6.25 * xMin * xMin : 0.04;
    const adjR = rx - off;
    const adjG = ry - off;
    const adjB = rz - off;
    const peak = Math.max(adjR, adjG, adjB);
    if (peak < startC) {
      lr = Math.max(0, adjR);
      lg = Math.max(0, adjG);
      lb = Math.max(0, adjB);
    } else {
      const d = 1 - startC;
      const newPeak = 1 - (d * d) / (peak + d - startC);
      const s = newPeak / Math.max(peak, 1e-5);
      const g = 1 - 1 / (0.15 * (peak - newPeak) + 1);
      lr = adjR * s * (1 - g) + newPeak * g;
      lg = adjG * s * (1 - g) + newPeak * g;
      lb = adjB * s * (1 - g) + newPeak * g;
    }
  } else if (tonemapCode === TONEMAP_SHADER_MODE.cineon) {
    const cineon = (v: number) => {
      const t = Math.max(0, v - 0.004);
      const c = (t * (6.2 * t + 0.5)) / (t * (6.2 * t + 1.7) + 0.06);
      return Math.max(0, c) ** 2.2;
    };
    lr = cineon(rx);
    lg = cineon(ry);
    lb = cineon(rz);
  } else if (tonemapCode === TONEMAP_SHADER_MODE.reinhardExtended) {
    const luma = rx * 0.2126 + ry * 0.7152 + rz * 0.0722;
    const lumaP = (luma * (1 + luma / 16)) / (1 + luma);
    const s = lumaP / Math.max(luma, 1e-5);
    lr = Math.min(1, Math.max(0, rx * s));
    lg = Math.min(1, Math.max(0, ry * s));
    lb = Math.min(1, Math.max(0, rz * s));
  } else {
    lr = Math.min(1, Math.max(0, rx));
    lg = Math.min(1, Math.max(0, ry));
    lb = Math.min(1, Math.max(0, rz));
  }
  const toSrgb = (c: number) => {
    const v = Math.min(1, Math.max(0, c));
    return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  if (encodeSrgb) {
    return [toSrgb(lr), toSrgb(lg), toSrgb(lb), color[3]];
  }
  return [
    Math.min(1, Math.max(0, lr)),
    Math.min(1, Math.max(0, lg)),
    Math.min(1, Math.max(0, lb)),
    color[3],
  ];
}

export function packBackgroundCubeUniform(
  out: Float32Array,
  invViewProj: Float32Array,
  input: Pick<
    KernelStandardFrameInput,
    | 'backgroundIntensity'
    | 'backgroundBlurriness'
    | 'backgroundRotationRows'
    | 'backgroundCubeMipCount'
    | 'backgroundCubePrefiltered'
  >,
  directModePlusOne = 0,
  directEncodeSrgb = false,
  directExposure = 1,
): void {
  out.set(invViewProj, 0);
  const r = input.backgroundRotationRows;
  if (r !== undefined) {
    out[16] = r[0];
    out[17] = r[1];
    out[18] = r[2];
    out[19] = 0;
    out[20] = r[3];
    out[21] = r[4];
    out[22] = r[5];
    out[23] = 0;
    out[24] = r[6];
    out[25] = r[7];
    out[26] = r[8];
    out[27] = 0;
  } else {
    out[16] = 1;
    out[17] = 0;
    out[18] = 0;
    out[19] = 0;
    out[20] = 0;
    out[21] = 1;
    out[22] = 0;
    out[23] = 0;
    out[24] = 0;
    out[25] = 0;
    out[26] = 1;
    out[27] = 0;
  }
  const intensity =
    input.backgroundIntensity !== undefined && Number.isFinite(input.backgroundIntensity)
      ? Math.max(0, input.backgroundIntensity)
      : 1.0;
  const blur =
    input.backgroundBlurriness !== undefined && Number.isFinite(input.backgroundBlurriness)
      ? Math.max(0, Math.min(1, input.backgroundBlurriness))
      : 0;
  const mipCount = Math.max(1, input.backgroundCubeMipCount ?? 1);
  const prefiltered = input.backgroundCubePrefiltered === true;
  const maxSpecMip = prefiltered ? Math.max(0, mipCount - 2) : Math.max(0, mipCount - 1);
  const clampedBlur = Math.min(1, Math.max(0, blur));
  const blurLod =
    clampedBlur <= 0
      ? 0
      : prefiltered
        ? clampedBlur * (1.7 - 0.7 * clampedBlur) * maxSpecMip
        : clampedBlur * maxSpecMip;
  out[28] = intensity;
  out[29] = blurLod;
  out[30] = 0;
  out[31] = 0;
  out[32] = directModePlusOne;
  out[33] = directEncodeSrgb ? 1 : 0;
  out[34] = directExposure;
  out[35] = 0;
}

function isCameraProjOrtho(proj: Float32Array | undefined): boolean {
  return (
    proj !== undefined &&
    proj.length >= 16 &&
    Math.abs((proj[15] ?? 0) - 1) < 1e-4 &&
    Math.abs(proj[11] ?? 0) < 1e-4
  );
}

function writeViewMatrixOrIdentity(
  f: Float32Array,
  view: Float32Array | undefined,
  offset: number,
): void {
  if (view !== undefined && view.length >= 16) {
    f.set(view.subarray(0, 16), offset);
    return;
  }
  f[offset] = 1;
  f[offset + 5] = 1;
  f[offset + 10] = 1;
  f[offset + 15] = 1;
}

const INV_VIEW_PROJ_SCRATCH = new Float32Array(16);
/** Cube shadows the atlas can hold: six of its 28 slots each. Matches `point_shadows` in the view block. */
const MAX_POINT_SHADOW_CASTERS = 4;

export function packStandardViewTailUniforms(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  pointShadows: readonly KernelStandardPointShadowState[] | undefined,
  shadowNormalBias: number,
  shadowLight: KernelStandardLightInput | undefined,
  hasContactShadow: boolean,
  isMsaa = false,
  spotShadows?: readonly KernelStandardSpotShadowState[] | undefined,
  activeCascadeVps?: readonly Float32Array[] | undefined,
  atlasCols = 1,
  atlasRows = 1,
  temporalActive = false,
  temporalFrameIndex = 0,
  directOutputModePlusOne = 0,
  directOutputEncodeSrgb = false,
  forwardSsrUniform?: {
    readonly prevViewProj: Float32Array;
    readonly active: boolean;
    readonly maxDistance: number;
    readonly thickness: number;
    readonly maxRoughness: number;
    readonly hasSsaoMask: boolean;
  },
  tailExtras?: {
    readonly externalOpaqueFog?: boolean | undefined;
    readonly solarTransmittance?: boolean | undefined;
    readonly surfaceMipBias?: number | undefined;
    readonly outputDither?: boolean | undefined;
    readonly premultipliedAlpha?: boolean | undefined;
    readonly lumenTranslucencyFlags?: number | undefined;
    readonly prevElapsedSeconds?: number | undefined;
    readonly vsmDirectionalActive?: boolean | undefined;
    readonly hwrtDirectionalShadowActive?: boolean | undefined;
  },
): void {
  packStandardViewEnvAndPointShadowHeader(f, input, pointShadows);
  const viewMatOffset = 140 + MAX_POINT_SHADOW_CASTERS * 4;
  writeViewMatrixOrIdentity(f, input.camera.view, viewMatOffset);
  const cp1 = input.camera.clippingPlane1;
  if (cp1 !== undefined) {
    f[viewMatOffset + 16] = cp1[0];
    f[viewMatOffset + 17] = cp1[1];
    f[viewMatOffset + 18] = cp1[2];
    f[viewMatOffset + 19] = cp1[3];
  }
  f[viewMatOffset + 20] = input.camera.clipIntersection === true ? 1.0 : 0.0;
  f[viewMatOffset + 21] = shadowNormalBias;
  const clipCapsActive =
    input.camera.clipCaps === true && (hasAnyViewClippingPlane(input.camera) || cp1 !== undefined);
  f[viewMatOffset + 22] = clipCapsActive ? 1.0 : 0.0;
  f[viewMatOffset + 23] = isCameraProjOrtho(input.camera.proj) ? 1.0 : 0.0;
  const viewportPacked =
    ((Math.max(1, input.width | 0) & 0xffff) | ((Math.max(1, input.height | 0) & 0xffff) << 16)) >>>
    0;
  // view_flags: [render flags, packed viewport, bitcast(surfaceMipBias), clip plane metadata] at 180..183.
  const u32 = getCachedBufferU32View(f);
  u32[viewMatOffset + 24] = encodeStandardViewRenderFlags(
    input,
    shadowLight,
    hasContactShadow,
    isMsaa,
    temporalActive,
    temporalFrameIndex,
    tailExtras?.externalOpaqueFog === true,
    tailExtras?.solarTransmittance === true,
  );
  u32[viewMatOffset + 25] = viewportPacked >>> 0;
  writeStandardViewMipBias(f, u32, input, tailExtras?.surfaceMipBias);
  u32[viewMatOffset + 27] =
    (applyExtendedViewClippingPlanes(f, viewMatOffset, input.camera) |
      (tailExtras?.vsmDirectionalActive === true ? 65536 : 0)) >>>
    0;
  packPointShadowBiasUniform(f, viewMatOffset + 28, input.lights, pointShadows);
  packSpotShadowUniforms(f, spotShadows, activeCascadeVps, atlasCols, atlasRows);
  packStandardViewEnvAndInvVpTail(f, input);
  packAtmosphereAerialUniform(f, 420, input.atmosphereAerial);
  if (f.length >= 452) {
    packViewDirectOutputUniform(
      f,
      448,
      input,
      directOutputModePlusOne,
      directOutputEncodeSrgb,
      tailExtras,
    );
  }
  packForwardSsrViewUniform(f, 452, input, forwardSsrUniform);
  packShadowPcssViewUniform(f, 476, shadowLight, tailExtras?.hwrtDirectionalShadowActive === true);
  packStandardViewWaveETail(f, u32, input, temporalActive, temporalFrameIndex, tailExtras);
}

function packStandardViewEnvAndPointShadowHeader(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  pointShadows: readonly KernelStandardPointShadowState[] | undefined,
): void {
  const cp = input.camera.clippingPlane;
  if (cp !== undefined) {
    f[132] = cp[0];
    f[133] = cp[1];
    f[134] = cp[2];
    f[135] = cp[3];
  }
  if (input.envCubeTextureId !== undefined || input.envPrefilter2dTextureId !== undefined) {
    f[136] = Math.max(0, input.envCubeIntensity ?? 1.0);
    f[137] = Math.max(0, (input.envCubeMipCount ?? 1) - 1);
    f[138] = input.envCubePrefiltered === true ? 1.0 : 0.0;
  }
  f[139] =
    input.gbufferNormalMode === 'view-packed'
      ? 1.0
      : input.gbufferNormalMode === 'world'
        ? 2.0
        : 0.0;
  for (let slot = 0; slot < MAX_POINT_SHADOW_CASTERS; slot++) {
    const cast = pointShadows?.[slot];
    f[140 + slot * 4] = cast ? cast.lightIndex : -1;
    f[141 + slot * 4] = cast ? cast.baseSlot : 0;
    f[142 + slot * 4] = cast ? cast.near : 0;
    f[143 + slot * 4] = cast ? cast.far : 0;
  }
}

function packStandardViewEnvAndInvVpTail(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
): void {
  const envRotOffset = 372;
  if (f.length >= envRotOffset + 4) {
    const er = input.envCubeRotation;
    if (er !== undefined) {
      const len = Math.hypot(er[0] ?? 0, er[1] ?? 0, er[2] ?? 0, er[3] ?? 1) || 1;
      f[envRotOffset] = (er[0] ?? 0) / len;
      f[envRotOffset + 1] = (er[1] ?? 0) / len;
      f[envRotOffset + 2] = (er[2] ?? 0) / len;
      f[envRotOffset + 3] = (er[3] ?? 1) / len;
    } else {
      f[envRotOffset] = 0;
      f[envRotOffset + 1] = 0;
      f[envRotOffset + 2] = 0;
      f[envRotOffset + 3] = 1;
    }
  }
  const envSkyShOffset = 376;
  if (f.length >= envSkyShOffset + 28) {
    const sh = input.envSkySh;
    if (sh !== undefined && sh.length >= 28) {
      f.set(sh.subarray(0, 28), envSkyShOffset);
      f[envSkyShOffset + 27] = 1.0;
    } else {
      f.fill(0, envSkyShOffset, envSkyShOffset + 28);
    }
  }
  const invViewProjOffset = 404;
  if (f.length >= invViewProjOffset + 16) {
    kernelMat4Invert(input.camera.viewProj, INV_VIEW_PROJ_SCRATCH);
    f.set(INV_VIEW_PROJ_SCRATCH, invViewProjOffset);
  }
}

function writeStandardViewMipBias(
  f: Float32Array,
  u32: Uint32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  overrideBias: number | undefined,
): void {
  const rawBias = overrideBias ?? input.surfaceMipBias ?? input.camera.surfaceMipBias;
  if (rawBias !== undefined && Number.isFinite(rawBias) && rawBias !== 0) {
    f[KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET] = rawBias;
  } else {
    u32[KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET] = 0;
  }
}

function packViewDirectOutputUniform(
  f: Float32Array,
  offset: number,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directOutputModePlusOne: number,
  directOutputEncodeSrgb: boolean,
  tailExtras?: {
    readonly outputDither?: boolean | undefined;
    readonly premultipliedAlpha?: boolean | undefined;
  },
): void {
  packDirectOutputUniform(f, offset, {
    enabled: directOutputModePlusOne > 0,
    tonemapCode: directOutputModePlusOne > 0 ? directOutputModePlusOne - 1 : 0,
    encodeSrgb: directOutputEncodeSrgb,
    whitePoint: input.camera.whitePoint,
    outputColorSpace: input.camera.outputColorSpace,
    outputDither:
      tailExtras?.outputDither ?? input.outputDither ?? input.camera.outputDither ?? true,
    premultipliedAlpha:
      tailExtras?.premultipliedAlpha ??
      input.premultipliedAlpha ??
      input.camera.premultipliedAlpha ??
      false,
    honorMaterialToneMapped: input.camera.honorMaterialToneMapped === true,
  });
}

function packForwardSsrViewUniform(
  f: Float32Array,
  offset: number,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  forwardSsrUniform?: {
    readonly prevViewProj: Float32Array;
    readonly active: boolean;
    readonly maxDistance: number;
    readonly thickness: number;
    readonly maxRoughness: number;
    readonly hasSsaoMask: boolean;
  },
): void {
  if (f.length < offset + 24) return;
  if (forwardSsrUniform !== undefined && forwardSsrUniform.prevViewProj.length >= 16) {
    f.set(forwardSsrUniform.prevViewProj.subarray(0, 16), offset);
  } else {
    f.set(input.camera.viewProj.subarray(0, 16), offset);
  }
  f[offset + 16] = forwardSsrUniform?.active === true ? 1.0 : 0.0;
  f[offset + 17] = forwardSsrUniform?.maxDistance ?? 12.0;
  f[offset + 18] = forwardSsrUniform?.thickness ?? 0.2;
  f[offset + 19] = forwardSsrUniform?.maxRoughness ?? 0.65;
  const camNear =
    input.camera.near !== undefined && input.camera.near > 0 ? input.camera.near : 0.1;
  const rawFar = input.camera.far;
  const camFar =
    rawFar === undefined
      ? 100
      : !Number.isFinite(rawFar) || rawFar <= 0
        ? 0
        : rawFar > camNear
          ? rawFar
          : 100;
  const camOrtho =
    isCameraProjOrtho(input.camera.proj) || input.camera.projection === 'orthographic';
  f[offset + 20] = camNear;
  f[offset + 21] = camFar;
  f[offset + 22] = camOrtho ? 1.0 : 0.0;
  f[offset + 23] = forwardSsrUniform?.hasSsaoMask === true ? 1.0 : 0.0;
}

function packShadowPcssViewUniform(
  f: Float32Array,
  offset: number,
  shadowLight: KernelStandardLightInput | undefined,
  hwrtDirectionalShadowActive = false,
): void {
  if (f.length < offset + 4) return;
  const pcssAngRad =
    shadowLight?.shadowAngularRadius !== undefined &&
    Number.isFinite(shadowLight.shadowAngularRadius) &&
    shadowLight.shadowAngularRadius > 0
      ? shadowLight.shadowAngularRadius
      : 0.00872665;
  const pcssMaxPenumbra =
    shadowLight?.shadowMaxPenumbraTexels !== undefined &&
    Number.isFinite(shadowLight.shadowMaxPenumbraTexels) &&
    shadowLight.shadowMaxPenumbraTexels > 0
      ? shadowLight.shadowMaxPenumbraTexels
      : 4.0;
  f[offset + 0] = Math.tan(pcssAngRad);
  f[offset + 1] = pcssMaxPenumbra;
  f[offset + 2] = hwrtDirectionalShadowActive ? 1.0 : 0.0;
  f[offset + 3] = 0;
}

export function packAtmosphereAerialUniform(
  f: Float32Array,
  offset: number,
  aerial: KernelStandardAtmosphereAerialInput | undefined,
): void {
  if (f.length < offset + 28) return;
  if (aerial === undefined || !(aerial.aerialPerspectiveDistanceScale > 0)) {
    f.fill(0, offset, offset + 28);
    return;
  }
  f[offset + 0] = aerial.sunDirection[0];
  f[offset + 1] = aerial.sunDirection[1];
  f[offset + 2] = aerial.sunDirection[2];
  f[offset + 3] = aerial.sunIntensity;
  f[offset + 4] = aerial.sunColor[0];
  f[offset + 5] = aerial.sunColor[1];
  f[offset + 6] = aerial.sunColor[2];
  f[offset + 7] = aerial.mieAnisotropy;
  f[offset + 8] = aerial.planetRadius * 0.001;
  f[offset + 9] = aerial.atmosphereHeight * 0.001;
  f[offset + 10] = aerial.aerialPerspectiveDistanceScale;
  f[offset + 11] = aerial.multipleScattering;
  f[offset + 12] = aerial.rayleighScattering[0] * 1000.0;
  f[offset + 13] = aerial.rayleighScattering[1] * 1000.0;
  f[offset + 14] = aerial.rayleighScattering[2] * 1000.0;
  f[offset + 15] = aerial.rayleighScaleHeight * 0.001;
  f[offset + 16] = aerial.mieScattering * 1000.0;
  f[offset + 17] = aerial.mieAbsorption * 1000.0;
  f[offset + 18] = aerial.mieScaleHeight * 0.001;
  f[offset + 19] = aerial.exposureScale;
  f[offset + 20] = aerial.absorption[0] * 1000.0;
  f[offset + 21] = aerial.absorption[1] * 1000.0;
  f[offset + 22] = aerial.absorption[2] * 1000.0;
  f[offset + 23] = aerial.absorptionPeakHeight * 0.001;
  f[offset + 24] = aerial.absorptionHalfWidth * 0.001;
  f[offset + 25] = aerial.fastMode === true ? 1.0 : 0.0;
  f[offset + 26] = 0.0;
  f[offset + 27] = 0.0;
}

function packPointShadowBiasUniform(
  f: Float32Array,
  pointBiasOffset: number,
  lights: readonly KernelStandardLightInput[],
  pointShadows: readonly KernelStandardPointShadowState[] | undefined,
): void {
  const firstPs = pointShadows?.[0];
  const pLight = firstPs !== undefined ? lights[firstPs.lightIndex] : undefined;
  f[pointBiasOffset] =
    pLight?.shadowBias !== undefined && Number.isFinite(pLight.shadowBias)
      ? Math.max(0, pLight.shadowBias)
      : 0.08;
  f[pointBiasOffset + 1] =
    pLight?.shadowNormalBias !== undefined && Number.isFinite(pLight.shadowNormalBias)
      ? Math.max(0, pLight.shadowNormalBias)
      : 0.6;
  f[pointBiasOffset + 2] = pLight?.shadowBiasMode !== undefined ? 1.0 : 0.0;
  f[pointBiasOffset + 3] = pLight?.shadowBiasMode === 'constant' ? 1.0 : 0.0;
}

export function runStandardFrameCulls(
  kernel: RenderKernelExecutionTarget,
  supportsScene4Bgl: boolean,
  renderShadowPass: boolean,
  cascadeCount: number,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  cascadeLayerMasks: Uint32Array,
  camera: KernelStandardCameraInput,
  planarCaptures?: readonly KernelStandardPlanarCaptureInput[],
): Result<
  {
    readonly mainCullId: CullId;
    readonly shadowCullIds: readonly CullId[];
    readonly planarCullIds: readonly CullId[];
  },
  KernelError
> {
  if (!supportsScene4Bgl) {
    return ok({ mainCullId: 1 as CullId, shadowCullIds: [], planarCullIds: [] });
  }
  const shadowCullIds: CullId[] = [];
  if (renderShadowPass) {
    for (let c = 0; c < cascadeCount; c++) {
      const sc = kernel.cull({
        viewProj: cascadeVps[c] as Float32Array,
        cameraPos: cascadeCamPositions[c] as readonly [number, number, number],
        layerMask: cascadeLayerMasks[c] ?? 0xffff_ffff,
        flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
      });
      if (!sc.ok) return sc;
      shadowCullIds.push(sc.value.cullId);
    }
  }
  const planarCullIds: CullId[] = [];
  if (planarCaptures !== undefined && planarCaptures.length > 0) {
    for (let i = 0; i < planarCaptures.length; i++) {
      const cap = planarCaptures[i] as KernelStandardPlanarCaptureInput;
      const pc = kernel.cull({
        viewProj: cap.camera.viewProj,
        cameraPos: cap.camera.position,
        layerMask: cap.camera.cullMask ?? 0xffff_ffff,
        flags: 0,
      });
      if (!pc.ok) return pc;
      planarCullIds.push(pc.value.cullId);
    }
  }
  const mc = kernel.cull({
    viewProj: camera.viewProj,
    cameraPos: camera.position,
    layerMask: camera.cullMask ?? 0xffff_ffff,
    flags: 0,
  });
  if (!mc.ok) return mc;
  return ok({ mainCullId: mc.value.cullId, shadowCullIds, planarCullIds });
}

function clampUnit(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function packMaterialSubsurfaceUniform(
  input: KernelStandardMaterialInput,
  out: Float32Array,
): void {
  if (input.shadingModel === 'subsurface' || input.shadingModel === 'preintegrated-skin') {
    out[76] = clampUnit(input.subsurfaceColor?.[0] ?? 0.9);
    out[77] = clampUnit(input.subsurfaceColor?.[1] ?? 0.25);
    out[78] = clampUnit(input.subsurfaceColor?.[2] ?? 0.15);
    out[79] = clampUnit(input.subsurfaceOpacity ?? 0.5);
    return;
  }
  const sssMm = input.subsurfaceProfileMm;
  const sssMask = input.subsurfaceScatterMask ?? 0.0;
  if (sssMm !== undefined && sssMask > 0.1) {
    out[76] = clampUnit((sssMm[0] ?? 0) / 12);
    out[77] = clampUnit((sssMm[1] ?? 0) / 12);
    out[78] = clampUnit((sssMm[2] ?? 0) / 12);
    out[79] = clampUnit(sssMask);
    return;
  }
  packFoliageOrZeroSubsurfaceUniform(input, out);
}

function packFoliageOrZeroSubsurfaceUniform(
  input: KernelStandardMaterialInput,
  out: Float32Array,
): void {
  const isFoliage =
    input.shadingModel === 'two-sided-foliage' ||
    input.twoSidedFoliage === true ||
    (input.diffuseTransmission ?? 0) > 0;
  if (isFoliage) {
    out[76] = clampUnit(input.diffuseTransmissionColor?.[0] ?? 1);
    out[77] = clampUnit(input.diffuseTransmissionColor?.[1] ?? 1);
    out[78] = clampUnit(input.diffuseTransmissionColor?.[2] ?? 1);
    out[79] = 0;
    return;
  }
  out[76] = out[77] = out[78] = out[79] = 0;
}

function resolveMaterialDefaultSheen(input: KernelStandardMaterialInput): number {
  if (input.sheen !== undefined) return input.sheen;
  const sc = input.sheenColor;
  return sc !== undefined && (sc[0] > 0 || sc[1] > 0 || sc[2] > 0) ? 1.0 : 0.0;
}

function packMaterialSpecularAndTailWords(
  input: KernelStandardMaterialInput,
  out: Float32Array,
): void {
  if (out.length >= 40) {
    const spc = input.specularColor;
    out[36] = spc ? spc[0] : 1.0;
    out[37] = spc ? spc[1] : 1.0;
    out[38] = spc ? spc[2] : 1.0;
    out[39] = input.iridescence ?? (input.shadingModel === 'iridescence' ? 1.0 : 0.0);
  }
  if (out.length >= 76) packMaterialTransmissionAndIridescenceWords(input, out);
  if (out.length >= 80) packMaterialSubsurfaceUniform(input, out);
}

function packPhysicalMaterialParams(input: KernelStandardMaterialInput, out: Float32Array): void {
  const sc = input.sheenColor;
  out[15] = resolveMaterialDefaultSheen(input);
  out[24] = input.clearcoat ?? 0.0;
  out[25] = input.clearcoatRoughness ?? 0.0;
  out[26] = input.sheenRoughness ?? 1.0;
  out[27] = input.ior ?? 1.5;
  out[28] = sc ? sc[0] : 0.0;
  out[29] = sc ? sc[1] : 0.0;
  out[30] = sc ? sc[2] : 0.0;
  out[31] = input.transmission ?? 0.0;
  out[32] = input.anisotropy ?? input.anisotropyStrength ?? 0.0;
  out[33] = input.anisotropyRotation ?? 0.0;
  out[34] = input.specularIntensity ?? 1.0;
  out[35] = input.bumpScale ?? 0.0;
  packMaterialSpecularAndTailWords(input, out);
}

function packMaterialTransmissionAndIridescenceWords(
  input: KernelStandardMaterialInput,
  out: Float32Array,
): void {
  out[68] = input.thickness ?? 0.0;
  const attenDist = input.attenuationDistance;
  out[69] =
    attenDist !== undefined && Number.isFinite(attenDist) && attenDist > 0 ? attenDist : 0.0;
  out[70] = input.transmissionTextureScale ?? 1.0;
  out[71] = input.thicknessTextureScale ?? 1.0;
  out[72] = input.attenuationColor?.[0] ?? 1.0;
  out[73] = input.attenuationColor?.[1] ?? 1.0;
  out[74] = input.attenuationColor?.[2] ?? 1.0;
  const irIor =
    Math.round(Math.min(1, Math.max(0, (input.iridescenceIor ?? 1.3) - 1.0)) * 255) & 0xff;
  const irMax =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMax ?? 400)) / 8) & 0xff;
  const irMin =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMin ?? 100)) / 8) & 0xff;
  out[75] = (irIor | (irMax << 8) | (irMin << 16)) >>> 0;
}

function packMaterialExtraFlags(input: KernelStandardMaterialInput): number {
  const alphaCh = (input.alphaTextureChannel ?? 3) & 3;
  return (
    ((input.alphaCutoff ?? 0) > 0 ? 2 : 0) |
    (input.unlit === true ? 8 : 0) |
    (input.flipYBaseColor === true ? 16 : 0) |
    (input.vertexColors === true ? 32 : 0) |
    (input.fog === false ? 64 : 0) |
    (input.flatShading === true ? 128 : 0) |
    (input.alphaHash === true ? 256 : 0) |
    (input.alphaToCoverage === true ? 512 : 0) |
    (input.premultipliedAlpha === true ? 1024 : 0) |
    (input.noBlending === true ? 2048 : 0) |
    (input.mirroredFrontFace === true ? 4096 : 0) |
    (input.additive === true ? 8192 : 0) |
    (input.hasBumpMap === true || input.bumpTextureKey !== undefined ? 16384 : 0) |
    (input.hasAlphaTexture === true ? 32768 : 0) |
    (alphaCh << 16) |
    (input.toneMapped === false ? 262144 : 0)
  );
}

function packShadingModelMetaWord(input: KernelStandardMaterialInput): number {
  const shAlpha =
    input.shadowAlphaMode === 'opaque' ? 2 : input.shadowAlphaMode === 'texture' ? 1 : 0;
  const thinStg =
    input.thinTranslucentStage === 'filter' ? 1 : input.thinTranslucentStage === 'radiance' ? 2 : 0;
  const profileId =
    (input.compactSubsurfaceProfileId ?? input.subsurfaceCompactProfileId ?? 1) & 0xff;
  return (
    (encodeKernelShadingModelCode(input.shadingModel) |
      (profileId << 8) |
      ((shAlpha & 3) << 16) |
      ((thinStg & 3) << 18)) >>>
    0
  );
}

function resolveDiffuseTransmissionFactor(input: KernelStandardMaterialInput): number {
  if (input.diffuseTransmission !== undefined) return input.diffuseTransmission;
  return input.shadingModel === 'two-sided-foliage' || input.twoSidedFoliage === true ? 0.5 : 0.0;
}

function packMaterialLocalClippingPlanes(
  input: KernelStandardMaterialInput,
  out: Float32Array,
): void {
  const clipPlanes = input.clippingPlanes;
  const diffTrans = resolveDiffuseTransmissionFactor(input);
  if (clipPlanes !== undefined && clipPlanes.length > 0 && out.length >= 68) {
    const cnt = Math.min(6, clipPlanes.length);
    out[40] = cnt;
    out[41] = input.clippingIntersection === true ? 1.0 : 0.0;
    out[42] = input.clipShadows === true ? 1.0 : 0.0;
    out[43] = diffTrans;
    for (let i = 0; i < cnt; i++) {
      const p = clipPlanes[i];
      if (p !== undefined) out.set(p, 44 + i * 4);
    }
    return;
  }
  if (out.length >= 44) {
    out[40] = out[41] = out[42] = 0;
    out[43] = diffTrans;
  }
}

export function packMaterialParams(input: KernelStandardMaterialInput, out: Float32Array): void {
  const transparent =
    input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
  const extraFlags = packMaterialExtraFlags(input);
  writeKernelMaterialUniform(
    out,
    input,
    transparent,
    input.normalTextureKey !== undefined && input.hasBumpMap !== true,
    extraFlags,
  );
  const nsX = input.normalScale ?? 1.0;
  out[13] = input.normalScaleY ?? nsX;
  out[14] = input.envMapIntensity ?? 1.0;
  writeMaterialUvTransform(out, input.uvTransform);
  out[22] = input.flipYSlotMask ?? 0;
  out[23] = packShadingModelMetaWord(input);
  packPhysicalMaterialParams(input, out);
  packMaterialLocalClippingPlanes(input, out);
  if (input.extraParams !== undefined && input.extraParams.length > 0) {
    out.set(input.extraParams, MATERIAL_UBO_FLOATS);
  }
}

export function floatArraysEqual(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] as number;
    const bv = b[i] as number;
    if (av !== bv && (!Number.isNaN(av) || !Number.isNaN(bv))) return false;
  }
  return true;
}

export interface CameraFrustumRays {
  readonly nearPts: readonly number[];
  readonly farPts: readonly number[];
  readonly dNear: number;
  readonly dFar: number;
}

const FRUSTUM_NDC_XY: readonly (readonly [number, number])[] = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

function unprojectNdcPoint(
  invVp: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  out: number[],
): boolean {
  const x =
    (invVp[0] as number) * nx +
    (invVp[4] as number) * ny +
    (invVp[8] as number) * nz +
    (invVp[12] as number);
  const y =
    (invVp[1] as number) * nx +
    (invVp[5] as number) * ny +
    (invVp[9] as number) * nz +
    (invVp[13] as number);
  const z =
    (invVp[2] as number) * nx +
    (invVp[6] as number) * ny +
    (invVp[10] as number) * nz +
    (invVp[14] as number);
  const w =
    (invVp[3] as number) * nx +
    (invVp[7] as number) * ny +
    (invVp[11] as number) * nz +
    (invVp[15] as number);
  if (!Number.isFinite(w) || Math.abs(w) < 1e-6) return false;
  const invW = 1 / w;
  const wx = x * invW;
  const wy = y * invW;
  const wz = z * invW;
  if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) return false;
  out.push(wx, wy, wz);
  return true;
}

export function extractCameraFrustumRays(
  viewProj: Float32Array,
  invVpScratch: Float32Array,
  camPos: readonly [number, number, number],
): CameraFrustumRays | undefined {
  kernelMat4Invert(viewProj, invVpScratch);
  const nearPts: number[] = [];
  const farPts: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [nx, ny] = FRUSTUM_NDC_XY[i] as readonly [number, number];
    if (!unprojectNdcPoint(invVpScratch, nx, ny, 0, nearPts)) return undefined;
    if (!unprojectNdcPoint(invVpScratch, nx, ny, 1, farPts)) return undefined;
  }
  let ncx = 0;
  let ncy = 0;
  let ncz = 0;
  let fcx = 0;
  let fcy = 0;
  let fcz = 0;
  for (let i = 0; i < 4; i++) {
    const b = i * 3;
    ncx += (nearPts[b] as number) * 0.25;
    ncy += (nearPts[b + 1] as number) * 0.25;
    ncz += (nearPts[b + 2] as number) * 0.25;
    fcx += (farPts[b] as number) * 0.25;
    fcy += (farPts[b + 1] as number) * 0.25;
    fcz += (farPts[b + 2] as number) * 0.25;
  }
  const fx = fcx - ncx;
  const fy = fcy - ncy;
  const fz = fcz - ncz;
  const fLen = Math.hypot(fx, fy, fz);
  if (!Number.isFinite(fLen) || fLen < 1e-2) return undefined;
  const invF = 1 / fLen;
  const dfx = fx * invF;
  const dfy = fy * invF;
  const dfz = fz * invF;
  const dNear = (ncx - camPos[0]) * dfx + (ncy - camPos[1]) * dfy + (ncz - camPos[2]) * dfz;
  const dFar = (fcx - camPos[0]) * dfx + (fcy - camPos[1]) * dfy + (fcz - camPos[2]) * dfz;
  if (!(dFar > dNear + 1e-2)) return undefined;
  return { nearPts, farPts, dNear, dFar };
}

export function computeCascadeSplitBounds(
  cascadeCount: number,
  maxDist: number,
  splitLambda: number | undefined,
): readonly number[] {
  const splits: number[] = [];
  const nearSplit = 0.1;
  const hasLam = splitLambda !== undefined && Number.isFinite(splitLambda);
  const lam = hasLam ? Math.max(0, Math.min(1, splitLambda)) : 0;
  for (let c = 0; c < cascadeCount; c++) {
    const frac = Math.min(1, (c + 1) / cascadeCount);
    if (hasLam) {
      const logS = nearSplit * (maxDist / nearSplit) ** frac;
      const uniS = nearSplit + frac * (maxDist - nearSplit);
      splits.push(lam * logS + (1 - lam) * uniS);
    } else {
      splits.push(maxDist * frac);
    }
  }
  return splits;
}

export function fitFrustumSliceBoundingSphere(
  rays: CameraFrustumRays,
  sliceNear: number,
  sliceFar: number,
): { readonly cx: number; readonly cy: number; readonly cz: number; readonly radius: number } {
  const span = rays.dFar - rays.dNear;
  const s0 = Math.max(rays.dNear, Math.min(rays.dFar - 0.5, sliceNear));
  const s1 = Math.max(s0 + 0.5, Math.min(rays.dFar, sliceFar));
  const t0 = Math.max(0, Math.min(1, (s0 - rays.dNear) / span));
  const t1 = Math.max(0, Math.min(1, (s1 - rays.dNear) / span));
  const corners = new Float32Array(24);
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < 4; i++) {
    const b = i * 3;
    const nx = rays.nearPts[b] as number;
    const ny = rays.nearPts[b + 1] as number;
    const nz = rays.nearPts[b + 2] as number;
    const dx = (rays.farPts[b] as number) - nx;
    const dy = (rays.farPts[b + 1] as number) - ny;
    const dz = (rays.farPts[b + 2] as number) - nz;
    const p0x = nx + dx * t0;
    const p0y = ny + dy * t0;
    const p0z = nz + dz * t0;
    const p1x = nx + dx * t1;
    const p1y = ny + dy * t1;
    const p1z = nz + dz * t1;
    corners[i * 3] = p0x;
    corners[i * 3 + 1] = p0y;
    corners[i * 3 + 2] = p0z;
    corners[12 + i * 3] = p1x;
    corners[12 + i * 3 + 1] = p1y;
    corners[12 + i * 3 + 2] = p1z;
    cx += (p0x + p1x) * 0.125;
    cy += (p0y + p1y) * 0.125;
    cz += (p0z + p1z) * 0.125;
  }
  let maxR = 0.5;
  for (let i = 0; i < 8; i++) {
    const b = i * 3;
    const r = Math.hypot(
      (corners[b] as number) - cx,
      (corners[b + 1] as number) - cy,
      (corners[b + 2] as number) - cz,
    );
    if (r > maxR) maxR = r;
  }
  return { cx, cy, cz, radius: maxR * 1.02 };
}

export function buildSnappedCascadeOrthoVp(
  center: readonly [number, number, number],
  radius: number,
  dir: readonly [number, number, number],
  up: readonly [number, number, number],
  pullback: number,
  tileDim: number,
  viewScratch: Float32Array,
  orthoScratch: Float32Array,
  vpOut: Float32Array,
  eyeOut: [number, number, number],
): void {
  const rawEye: [number, number, number] = [
    center[0] - dir[0] * pullback,
    center[1] - dir[1] * pullback,
    center[2] - dir[2] * pullback,
  ];
  kernelMat4LookAt(rawEye, center, up, viewScratch);
  const texelWorld = (2 * radius) / Math.max(1, tileDim);
  const rx = viewScratch[0] as number;
  const ry = viewScratch[4] as number;
  const rz = viewScratch[8] as number;
  const ux = viewScratch[1] as number;
  const uy = viewScratch[5] as number;
  const uz = viewScratch[9] as number;
  const projX = center[0] * rx + center[1] * ry + center[2] * rz;
  const projY = center[0] * ux + center[1] * uy + center[2] * uz;
  const snapDx = Math.floor(projX / texelWorld) * texelWorld - projX;
  const snapDy = Math.floor(projY / texelWorld) * texelWorld - projY;
  const snappedCenter: [number, number, number] = [
    center[0] + rx * snapDx + ux * snapDy,
    center[1] + ry * snapDx + uy * snapDy,
    center[2] + rz * snapDx + uz * snapDy,
  ];
  eyeOut[0] = snappedCenter[0] - dir[0] * pullback;
  eyeOut[1] = snappedCenter[1] - dir[1] * pullback;
  eyeOut[2] = snappedCenter[2] - dir[2] * pullback;
  kernelMat4LookAt(eyeOut, snappedCenter, up, viewScratch);
  kernelMat4OrthoReverseZ(
    -radius,
    radius,
    -radius,
    radius,
    0.5,
    pullback + radius * 2,
    orthoScratch,
  );
  kernelMat4Multiply(orthoScratch, viewScratch, vpOut);
}

function applyExplicitCascadeSplits(
  f: Float32Array,
  explicitSplits: readonly number[],
  maxDist: number,
  isMainView: boolean,
  useCachedShadowVps: boolean,
  cachedSplits: Float32Array,
  lastShadowCascadeSplits: Float32Array,
): void {
  for (let c = 0; c < 3; c++) {
    const raw = explicitSplits[Math.min(c, explicitSplits.length - 1)] ?? maxDist;
    const val = Number.isFinite(raw) && raw > 0 ? raw : maxDist;
    if (isMainView && (!useCachedShadowVps || (lastShadowCascadeSplits[c] ?? 0) <= 0)) {
      lastShadowCascadeSplits[c] = val;
    }
    const cached = cachedSplits[c] ?? 0;
    f[80 + c] = useCachedShadowVps && cached > 0 ? cached : val;
  }
}

export function packStandardCascadeSplits(
  view: KernelViewUniform,
  f: Float32Array,
  shadowLight: KernelStandardLightInput | undefined,
  camera: KernelStandardCameraInput,
  isMainView: boolean,
  useCachedShadowVps: boolean,
  lastShadowCascadeSplits: Float32Array,
  cachedSplitsOverride?: Float32Array,
): void {
  view.cascadeSplits(shadowLight, camera);
  const maxDist = Math.max(2, shadowLight?.shadowDistance ?? 24);
  const explicitSplits = shadowLight?.shadowCascadeSplits;
  const cachedSplits = cachedSplitsOverride ?? lastShadowCascadeSplits;
  if (explicitSplits !== undefined && explicitSplits.length > 0) {
    applyExplicitCascadeSplits(
      f,
      explicitSplits,
      maxDist,
      isMainView,
      useCachedShadowVps,
      cachedSplits,
      lastShadowCascadeSplits,
    );
    return;
  }
  for (let c = 0; c < 3; c++) {
    if (isMainView) {
      lastShadowCascadeSplits[c] = f[80 + c] ?? maxDist * ((c + 1) * 0.25);
    } else if (useCachedShadowVps && (cachedSplits[c] ?? 0) > 0) {
      f[80 + c] = cachedSplits[c] as number;
    }
  }
}

export function resolveStandardShadowBiases(
  shadowLight: KernelStandardLightInput | undefined,
  _vp0: Float32Array | undefined,
): {
  readonly shadowBias: number;
  readonly shadowNormalBias: number;
} {
  const shadowBias =
    shadowLight?.shadowBias !== undefined && Number.isFinite(shadowLight.shadowBias)
      ? Math.max(0, shadowLight.shadowBias)
      : 0.00001;
  const shadowNormalBias =
    shadowLight?.shadowNormalBias !== undefined && Number.isFinite(shadowLight.shadowNormalBias)
      ? Math.max(0, shadowLight.shadowNormalBias)
      : 0;
  return { shadowBias, shadowNormalBias };
}

function resolveOutputTextureIds(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): readonly TextureOrTempId[] {
  if (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0) {
    return input.outputTextureIds;
  }
  return input.outputTextureId !== undefined ? [input.outputTextureId] : [];
}

function hasPostProcessingEnabled(input: Omit<KernelStandardFrameInput, 'objects'>): boolean {
  return (
    input.camera.ao?.enabled === true ||
    input.camera.sampleCount === 4 ||
    input.camera.bloom?.enabled === true ||
    input.camera.fxaa === true ||
    input.camera.outputEffects !== undefined ||
    input.skybox !== undefined
  );
}

export function resolveDirectOutputConfig(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  headless: boolean,
  outputFormat: GPUTextureFormat,
): {
  readonly outputTextureIds: readonly TextureOrTempId[];
  readonly hasExternalOutputTarget: boolean;
  readonly directTargetOutput: boolean;
  readonly outputColorFormats: readonly GPUTextureFormat[];
} {
  const outputTextureIds = resolveOutputTextureIds(input);
  const hasExternalOutputTarget = outputTextureIds.length > 0;
  const isSwapchainPreserve =
    !hasExternalOutputTarget &&
    !headless &&
    !hasPostProcessingEnabled(input) &&
    input.camera.clearColorOp === 'load';
  const isMultiOrDirectExternal =
    hasExternalOutputTarget &&
    (outputTextureIds.length > 1 ||
      input.outputDepthTextureId !== undefined ||
      input.outputTextureFormats !== undefined ||
      input.camera.clearColorOp === 'load' ||
      input.camera.clearDepthOp === 'load');
  const directTargetOutput = isMultiOrDirectExternal || isSwapchainPreserve;
  const outputColorFormats: readonly GPUTextureFormat[] =
    input.outputTextureFormats !== undefined && input.outputTextureFormats.length > 0
      ? input.outputTextureFormats
      : directTargetOutput && !hasExternalOutputTarget
        ? [outputFormat]
        : outputTextureIds.map(() => outputFormat);
  return { outputTextureIds, hasExternalOutputTarget, directTargetOutput, outputColorFormats };
}

export function computeSingleCascadeMatrix(
  c: number,
  cascadeCount: number,
  light: KernelStandardLightInput,
  dir: readonly [number, number, number],
  up: readonly [number, number, number],
  target: readonly [number, number, number],
  baseDist: number,
  shadowMapSize: number,
  frustumRays: CameraFrustumRays | undefined,
  splits: readonly number[],
  shadowViewScratch: Float32Array,
  shadowOrthoScratch: Float32Array,
  vpOut: Float32Array,
  camPosOut: [number, number, number],
): Float32Array {
  const explicitVp = light.shadowCascadeVps?.[c] ?? (c === 0 ? light.shadowViewProj : undefined);
  if (explicitVp !== undefined) {
    vpOut.set(explicitVp.subarray(0, 16), 0);
    const eye = light.shadowCascadePositions?.[c] ??
      light.position ?? [
        target[0] - dir[0] * baseDist,
        target[1] - dir[1] * baseDist,
        target[2] - dir[2] * baseDist,
      ];
    camPosOut[0] = eye[0];
    camPosOut[1] = eye[1];
    camPosOut[2] = eye[2];
    return vpOut;
  }
  if (frustumRays !== undefined) {
    const sliceNear = c === 0 ? 0.1 : (splits[c - 1] ?? 0.1);
    const sliceFar = splits[c] ?? baseDist;
    const sphere = fitFrustumSliceBoundingSphere(frustumRays, sliceNear, sliceFar);
    const pullback = Math.max(sphere.radius * 2.5, baseDist * 0.75);
    buildSnappedCascadeOrthoVp(
      [sphere.cx, sphere.cy, sphere.cz],
      sphere.radius,
      dir,
      up,
      pullback,
      shadowMapSize,
      shadowViewScratch,
      shadowOrthoScratch,
      vpOut,
      camPosOut,
    );
    return vpOut;
  }
  const scale = (c + 1) / Math.max(1, cascadeCount);
  const halfExtent = baseDist * 0.5 * scale;
  camPosOut[0] = target[0] - dir[0] * baseDist;
  camPosOut[1] = target[1] - dir[1] * baseDist;
  camPosOut[2] = target[2] - dir[2] * baseDist;
  kernelMat4OrthoReverseZ(
    -halfExtent,
    halfExtent,
    -halfExtent,
    halfExtent,
    0.5,
    baseDist * 2.5,
    shadowOrthoScratch,
  );
  kernelMat4LookAt(camPosOut, target, up, shadowViewScratch);
  kernelMat4Multiply(shadowOrthoScratch, shadowViewScratch, vpOut);
  return vpOut;
}

export function computePointShadowFaces(
  baseSlot: number,
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput,
  cascadeLayerMasks: Uint32Array,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  cascadeViewUboF32: readonly Float32Array[],
  shadowViewScratch: Float32Array,
  shadowOrthoScratch: Float32Array,
): {
  readonly near: number;
  readonly far: number;
  readonly pos: readonly [number, number, number];
} {
  const pos = light.position ?? [0, 2, 0];
  const far = Math.max(
    1,
    light.shadowDistance ?? (light.range !== undefined && light.range < 1e7 ? light.range : 30),
  );
  const near = Math.max(0.05, Math.min(far * 0.5, light.shadowNear ?? 0.1));
  const faceVps: Float32Array[] = [];
  for (let f = 0; f < 6; f++) {
    faceVps.push(cascadeVps[baseSlot + f] as Float32Array);
  }
  computePointShadowFaceMatricesReverseZ(
    pos,
    near,
    far,
    faceVps,
    shadowViewScratch as Float32Array<ArrayBuffer>,
    shadowOrthoScratch as Float32Array<ArrayBuffer>,
  );
  for (let f = 0; f < 6; f++) {
    const slot = baseSlot + f;
    cascadeLayerMasks[slot] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const vpOut = cascadeVps[slot] as Float32Array;
    const camPos = cascadeCamPositions[slot] as [number, number, number];
    camPos[0] = pos[0];
    camPos[1] = pos[1];
    camPos[2] = pos[2];
    const cUbo = cascadeViewUboF32[slot] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
  }
  return { near, far, pos };
}

export function selectVisibleFallbackDraws(
  draws: readonly KernelUniformFallbackDraw[],
  camera: KernelStandardCameraInput,
  visible: KernelUniformFallbackDraw[],
  transparent: KernelUniformFallbackDraw[],
): void {
  visible.length = 0;
  transparent.length = 0;
  const mask = camera.cullMask ?? 0xffff_ffff;
  for (const draw of draws) {
    if (((draw.layerMask ?? 0xffff_ffff) & mask) === 0) continue;
    (draw.transparent ? transparent : visible).push(draw);
  }
  const [x, y, z] = camera.position;
  const depth = (draw: KernelUniformFallbackDraw) =>
    quantizeDistSqU16(
      (draw.worldMatrix[12] as number) - x,
      (draw.worldMatrix[13] as number) - y,
      (draw.worldMatrix[14] as number) - z,
    );
  transparent.sort((a, b) => depth(b) - depth(a) || (a.entityOrder ?? 0) - (b.entityOrder ?? 0));
  for (const draw of transparent) visible.push(draw);
}

export function buildKernelTextureDesc(
  input: KernelStandardTextureInput,
  cfg: ReturnType<typeof resolveTextureUploadConfig>,
  updateTextureId: TextureId | undefined,
): KernelTextureDesc {
  return {
    width: cfg.width,
    height: cfg.height,
    format: cfg.format,
    mipLevelCount: cfg.mipLevelCount,
    arrayLayerCount: cfg.arrayLayerCount,
    ...(input.dimension === undefined ? {} : { dimension: input.dimension }),
    ...(input.textureBindingViewDimension === undefined
      ? {}
      : { textureBindingViewDimension: input.textureBindingViewDimension }),
    usage: cfg.usage,
    ...(input.prefilterEnvCubemap ? { prefilterEnvCubemap: true } : {}),
    ...(input.prefilterBlurSigma !== undefined && input.prefilterBlurSigma > 0
      ? { prefilterBlurSigma: input.prefilterBlurSigma }
      : {}),
    ...(updateTextureId === undefined ? {} : { updateTextureId }),
    ...(input.label === undefined ? {} : { label: input.label }),
  };
}

/**
 * Coalesces per-frame material parameter updates so pipelined async kernels flush them
 * inside the frame's SceneDelta (`OP_UPDATE_MATERIAL_PARAMS`) instead of issuing individual
 * synchronous C-ABI calls.
 */
export class PendingMaterialParamQueue<TRec extends { readonly params: Float32Array }> {
  private readonly pending = new Map<MaterialId, TRec>();

  get size(): number {
    return this.pending.size;
  }

  set(materialId: MaterialId, rec: TRec): void {
    this.pending.set(materialId, rec);
  }

  delete(materialId: MaterialId): void {
    this.pending.delete(materialId);
  }

  clear(): void {
    this.pending.clear();
  }

  flushToWriter(writer: SceneDeltaWriter): void {
    if (this.pending.size === 0) return;
    for (const [materialId, rec] of this.pending) {
      const p = rec.params;
      writer.updateMaterialParams(
        materialId,
        0,
        new Uint8Array(p.buffer, p.byteOffset, p.byteLength),
      );
    }
    this.pending.clear();
  }

  flushDirect(assets: Pick<KernelAssetApi, 'updateMaterialParams'>): void {
    if (this.pending.size === 0) return;
    for (const [materialId, rec] of this.pending) {
      if (assets.updateMaterialParams !== undefined) {
        const p = rec.params;
        assets.updateMaterialParams(
          materialId,
          new Uint8Array(p.buffer, p.byteOffset, p.byteLength),
        );
      }
    }
    this.pending.clear();
  }

  destroyMaterialIds(
    assets: Pick<KernelAssetApi, 'destroyMaterial'>,
    ids: readonly (MaterialId | undefined)[],
  ): void {
    for (const id of ids) {
      if (id === undefined) continue;
      this.pending.delete(id);
      assets.destroyMaterial(id);
    }
  }

  flushSync(
    kernel: Pick<RenderKernelExecutionTarget, 'beginSceneDelta' | 'commitSceneDelta'>,
    publication: {
      begin(writer: SceneDeltaWriter): void;
      accept(writer: SceneDeltaWriter): void;
      reject(writer: SceneDeltaWriter): void;
    },
    assets: Pick<KernelAssetApi, 'updateMaterialParams'>,
  ): Result<void, KernelError> {
    if (this.pending.size === 0) return ok(undefined);
    if (!kernel.beginSceneDelta || !kernel.commitSceneDelta) {
      this.flushDirect(assets);
      return ok(undefined);
    }
    const writer = kernel.beginSceneDelta();
    publication.begin(writer);
    this.flushToWriter(writer);
    if (writer.byteLength <= SCENE_DELTA_HEADER_BYTES) return ok(undefined);
    const committed = kernel.commitSceneDelta(writer);
    if (!committed.ok) {
      publication.reject(writer);
      return committed;
    }
    publication.accept(writer);
    return ok(undefined);
  }
}

function hasAnyViewClippingPlane(camera: KernelStandardCameraInput): boolean {
  return camera.clippingPlane !== undefined || (camera.clippingPlanes?.length ?? 0) > 0;
}

function applyExtendedViewClippingPlanes(
  f: Float32Array,
  viewMatOffset: number,
  camera: KernelStandardCameraInput,
): number {
  const extra = camera.clippingPlanes;
  const cp0 = camera.clippingPlane ?? extra?.[0];
  if (camera.clippingPlane === undefined && cp0 !== undefined) {
    f.set(cp0, 132);
  }
  const cp1 = camera.clippingPlane1 ?? extra?.[1];
  if (camera.clippingPlane1 === undefined && cp1 !== undefined) {
    f.set(cp1, viewMatOffset + 16);
  }
  return packActiveClipPlaneMeta(cp0, cp1, extra);
}

function packActiveClipPlaneMeta(
  cp0: readonly [number, number, number, number] | undefined,
  cp1: readonly [number, number, number, number] | undefined,
  extra: readonly (readonly [number, number, number, number])[] | undefined,
): number {
  let mask = 0;
  if (cp0 !== undefined) mask |= 1;
  if (cp1 !== undefined) mask |= 2;
  if (extra !== undefined) {
    for (let i = 2; i < Math.min(6, extra.length); i++) {
      if (extra[i] !== undefined) mask |= 1 << i;
    }
  }
  let count = 0;
  for (let i = 0; i < 6; i++) {
    if ((mask & (1 << i)) !== 0) count = i + 1;
  }
  return ((count & 0xff) | ((mask & 0x3f) << 8)) >>> 0;
}

function packStandardViewExtraClipPlanes(
  f: Float32Array,
  extraPlanes: readonly (readonly [number, number, number, number])[] | undefined,
): void {
  for (let idx = 0; idx < 4; idx++) {
    const plane = extraPlanes?.[idx + 2];
    const base = VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET + idx * 4;
    f[base] = plane?.[0] ?? 0;
    f[base + 1] = plane?.[1] ?? 0;
    f[base + 2] = plane?.[2] ?? 0;
    f[base + 3] = plane?.[3] ?? 0;
  }
}

function applyPreViewTranslationToStandardExpFog(
  f: Float32Array,
  fog: KernelStandardFrameInput['fog'],
  pvt: readonly [number, number, number] | undefined,
  aerial?: KernelStandardAtmosphereAerialInput | undefined,
): void {
  if (fog?.mode !== 'exp') return;
  if (aerial !== undefined && aerial.aerialPerspectiveDistanceScale > 0) {
    const atmoFog = computeAtmosphereHeightFogContribution(aerial);
    f[120] = (fog.color[0] ?? 0) + atmoFog[0];
    f[121] = (fog.color[1] ?? 0) + atmoFog[1];
    f[122] = (fog.color[2] ?? 0) + atmoFog[2];
  }
  if (pvt === undefined) return;
  const falloff = fog.heightFalloff ?? 0;
  if (falloff === 0) return;
  f[124] = (fog.density ?? 0.02) * Math.exp(Math.max(-60, Math.min(60, falloff * pvt[1])));
}

function resolveStandardViewMipBias(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  tailExtras?: { readonly surfaceMipBias?: number | undefined },
): number {
  const mipBias =
    tailExtras?.surfaceMipBias ?? input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0;
  return Number.isFinite(mipBias) ? mipBias : 0;
}

function packStandardViewWaveETail(
  f: Float32Array,
  u32: Uint32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  temporalActive: boolean,
  temporalFrameIndex: number,
  tailExtras?: {
    readonly surfaceMipBias?: number | undefined;
    readonly lumenTranslucencyFlags?: number | undefined;
    readonly prevElapsedSeconds?: number | undefined;
    readonly vsmDirectionalActive?: boolean | undefined;
    readonly hwrtDirectionalShadowActive?: boolean | undefined;
  },
): void {
  // VIEW_UNIFORM_BYTES = 2048 (VIEW_UNIFORM_FLOATS = 512, including translated_world_origin)
  if (f.length < 512) return;
  packStandardViewExtraClipPlanes(f, input.camera.clippingPlanes);
  f[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET] = resolveStandardViewMipBias(input, tailExtras);
  f[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 1] =
    ((temporalFrameIndex & 0xff) * ((Math.sqrt(5) - 1) * 0.5)) % 1;
  f[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 2] = temporalActive ? 1 : 0;
  f[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 3] =
    input.camera.fogStartsAtMirror === true ? 1 : 0;
  const vp = input.camera.viewport;
  const elapsedSeconds = input.elapsedSeconds ?? 0;
  const timeSec = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;
  const prevElapsed = tailExtras?.prevElapsedSeconds;
  const prevTimeSec =
    prevElapsed !== undefined && Number.isFinite(prevElapsed) ? prevElapsed : timeSec;
  f[VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET] = timeSec;
  f[VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET + 1] = prevTimeSec;
  f[VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET + 2] = vp?.[0] ?? 0;
  f[VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET + 3] = vp?.[1] ?? 0;
  const rawPvt = input.camera.preViewTranslation;
  const pvt = rawPvt ?? computePreViewTranslationF64(input.camera.position);
  f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET] = pvt[0];
  f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 1] = pvt[1];
  f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 2] = pvt[2];
  f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 3] =
    input.camera.sunSourceRadius ?? 0.00465;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET] = 0;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 1] = input.compactGbuffer === true ? 1 : 0;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 2] = rawPvt !== undefined ? 1 : 0;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 3] =
    (tailExtras?.lumenTranslucencyFlags ?? 0) >>> 0;
  applyPreViewTranslationToStandardExpFog(f, input.fog, rawPvt, input.atmosphereAerial);
}

const FORWARD_ONLY_SHADING_MODELS = new Set<string>([
  'unlit',
  'clear-coat',
  'sheen',
  'cloth',
  'anisotropy',
  'iridescence',
  'thin-translucent',
  'hair',
  'eye',
  'phong',
  'toon',
  'matcap',
  'depth',
  'distance',
  'shadow-catcher',
]);

const FORWARD_ONLY_EXTENDED_SLOTS = new Set<string>([
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'sheenColorTexture',
  'sheenRoughnessTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'anisotropyTexture',
  'transmissionTexture',
  'thicknessTexture',
  'gradientMapTexture',
  'matcapTexture',
]);

function hasForwardOnlyPhysicalScalars(input: KernelStandardMaterialInput): boolean {
  if (input.clearcoatEnabled === true || (input.clearcoat ?? 0) > 0) return true;
  if ((input.sheen ?? 0) > 0 || (input.clothWeight ?? 0) > 0) return true;
  const sc = input.sheenColor;
  if (sc !== undefined && (sc[0] > 0 || sc[1] > 0 || sc[2] > 0)) return true;
  if (Math.abs(input.anisotropy ?? input.anisotropyStrength ?? 0) > 0) return true;
  return (input.iridescence ?? 0) > 0 || (input.transmission ?? 0) > 0;
}

function hasForwardOnlyCoatOrSheenTextures(input: KernelStandardMaterialInput): boolean {
  return (
    input.clearcoatTextureKey !== undefined ||
    input.clearcoatRoughnessTextureKey !== undefined ||
    input.clearcoatNormalTextureKey !== undefined ||
    input.sheenColorTextureKey !== undefined ||
    input.sheenRoughnessTextureKey !== undefined
  );
}

function hasForwardOnlySpecOrLobeTextures(input: KernelStandardMaterialInput): boolean {
  return (
    input.iridescenceTextureKey !== undefined ||
    input.iridescenceThicknessTextureKey !== undefined ||
    input.anisotropyTextureKey !== undefined ||
    input.transmissionTextureKey !== undefined ||
    input.thicknessTextureKey !== undefined ||
    input.gradientMapTextureKey !== undefined ||
    input.matcapTextureKey !== undefined
  );
}

function hasForwardOnlyPhysicalLayer(input: KernelStandardMaterialInput): boolean {
  return (
    hasForwardOnlyPhysicalScalars(input) ||
    hasForwardOnlyCoatOrSheenTextures(input) ||
    hasForwardOnlySpecOrLobeTextures(input)
  );
}

export function needsForwardInDeferred(input: KernelStandardMaterialInput): boolean {
  if (input.forwardOnlyInDeferred === true) return true;
  if (input.unlit === true) return true;
  if (input.shadingModel !== undefined && FORWARD_ONLY_SHADING_MODELS.has(input.shadingModel)) {
    return true;
  }
  if (hasForwardOnlyPhysicalLayer(input)) return true;
  if (input.customDeferredGbufferShaderKey !== undefined) return false;
  if (input.customShaderKey !== undefined) return true;
  if (
    input.surfaceModuleWgsl !== undefined &&
    /\bfn\s+finish_surface\s*\(/.test(input.surfaceModuleWgsl)
  ) {
    return true;
  }
  if (input.extendedMaps !== undefined) {
    for (const [k, v] of Object.entries(input.extendedMaps)) {
      if (v !== undefined && FORWARD_ONLY_EXTENDED_SLOTS.has(k)) return true;
    }
  }
  return false;
}

type BackgroundFormatShader =
  | 'envBg'
  | 'envBgDepth'
  | 'envBgCube'
  | 'envBgCubeDepth'
  | 'skybox'
  | 'skyboxDepth'
  | 'presentBlit';

export function resolveSceneFormatShaderOverrides(
  directTargetOutput: boolean,
  directMergedPass: boolean,
  sceneFormat: GPUTextureFormat,
  hdrFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
  getShader: (kind: BackgroundFormatShader) => ShaderProgramId,
): Partial<KernelStandardPipelineFrame['shaders']> {
  const useDepthBackground = directTargetOutput && directMergedPass;
  const overrides: Partial<KernelStandardPipelineFrame['shaders']> = {};
  if (useDepthBackground || sceneFormat !== hdrFormat) {
    const envDepth = getShader('envBgDepth');
    const envCubeDepth = getShader('envBgCubeDepth');
    const skyboxDepth = getShader('skyboxDepth');
    Object.assign(overrides, {
      envBackground: useDepthBackground ? envDepth : getShader('envBg'),
      envBackgroundCube: useDepthBackground ? envCubeDepth : getShader('envBgCube'),
      skybox: useDepthBackground ? skyboxDepth : getShader('skybox'),
      envBackgroundDepth: envDepth,
      envBackgroundCubeDepth: envCubeDepth,
      skyboxDepth,
    });
  }
  if (directTargetOutput && sceneFormat !== outputFormat) {
    Object.assign(overrides, { presentBlitOutput: getShader('presentBlit') });
  }
  return overrides;
}

export function overlayFrameShaders<T extends object>(base: T, overrides: Partial<T>): T {
  return Object.defineProperties(
    Object.create(base),
    Object.getOwnPropertyDescriptors(overrides),
  ) as T;
}

export function destroyShaderIdRecord(
  destroyShaderProgram: (id: ShaderProgramId) => void,
  shaders: object,
): void {
  const seen = new Set<ShaderProgramId>();
  for (const id of Object.values(shaders)) {
    if (typeof id === 'number' && id !== 0 && !seen.has(id as ShaderProgramId)) {
      seen.add(id as ShaderProgramId);
      destroyShaderProgram(id as ShaderProgramId);
    }
  }
}

export function recordPreviousUnjitteredViewProj(
  dst: Float32Array,
  camera: {
    readonly unjitteredViewProj?: Float32Array | undefined;
    readonly viewProj: Float32Array;
  },
): void {
  const prevVpSrc = camera.unjitteredViewProj ?? camera.viewProj;
  if (prevVpSrc.length >= 16) {
    dst.set(prevVpSrc.subarray(0, 16));
  }
}

export interface MaterialPredicateEntry {
  readonly transparent: boolean;
  readonly queue: number;
  readonly input: KernelStandardMaterialInput;
  readonly baseColorTexId?: unknown;
  readonly normalTexId?: unknown;
  readonly metallicRoughnessTexId?: unknown;
  readonly emissiveTexId?: unknown;
  readonly occlusionTexId?: unknown;
}

export function hasAnyFullDeferredContextYMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (mat.transparent) continue;
    const sm = mat.input.shadingModel;
    if (
      sm === 'subsurface' ||
      sm === 'preintegrated-skin' ||
      sm === 'two-sided-foliage' ||
      (mat.input.diffuseTransmission ?? 0) > 0
    ) {
      return true;
    }
  }
  return false;
}

export function hasAnyForwardOnlyDeferredMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (!mat.transparent && needsForwardInDeferred(mat.input)) return true;
  }
  return false;
}

export function hasAnyDeferredGbufferMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (!mat.transparent && !needsForwardInDeferred(mat.input)) return true;
  }
  return false;
}

export function hasUncoveredForwardScreenShadowMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (mat.transparent) continue;
    const inp = mat.input;
    if (inp.customShaderKey !== undefined && inp.customScreenShadowShaderKey === undefined) {
      return true;
    }
    if (
      (inp.clearcoat ?? 0) > 0 ||
      (inp.sheen ?? 0) > 0 ||
      (inp.anisotropy ?? 0) > 0 ||
      (inp.transmission ?? 0) > 0
    ) {
      return true;
    }
  }
  return false;
}

export function hasAnyCustomOpaqueMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (!mat.transparent && mat.input.customShaderKey !== undefined) return true;
  }
  return false;
}

export function hasAnyCustomMaskedMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (
      !mat.transparent &&
      mat.input.customShaderKey !== undefined &&
      (mat.queue === 2346 || mat.queue === 2450 || mat.queue === 2489 || mat.queue === 2490)
    ) {
      return true;
    }
  }
  return false;
}

export function hasAnyTexturedMaterial(
  materials: ReadonlyMap<unknown, MaterialPredicateEntry>,
): boolean {
  for (const mat of materials.values()) {
    if (
      mat.baseColorTexId !== undefined ||
      mat.normalTexId !== undefined ||
      mat.metallicRoughnessTexId !== undefined ||
      mat.emissiveTexId !== undefined ||
      mat.occlusionTexId !== undefined
    ) {
      return true;
    }
  }
  return false;
}

export function syncHostVisibleAndTemporalFrame(
  host: {
    readonly supportsScene4Bgl: boolean;
    syncVisibleSurfaceFrame(
      vs: KernelStandardFrameInput['visibleSurface'],
      deferredPath: boolean,
      geometryLane: 'automatic' | 'direct' | undefined,
      width: number,
      height: number,
      camera?: KernelStandardCameraInput | undefined,
      needsTemporalUpload?: boolean | undefined,
      invalidMotionObjectIds?: ReadonlySet<number> | undefined,
    ): void;
  },
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
  topology: {
    readonly deferredSsr?: boolean | undefined;
    readonly deferredVisibleSurface?: boolean | undefined;
    readonly hasDeferredSceneData?: boolean | undefined;
    readonly msaaTemporal?: boolean | undefined;
  },
  width: number,
  height: number,
  invalidMotionObjectIds?: ReadonlySet<number> | undefined,
): void {
  const canUse4Bgl = host.supportsScene4Bgl && !directTargetOutput;
  const needsTemporalUpload =
    canUse4Bgl &&
    (topology.deferredSsr === true ||
      topology.deferredVisibleSurface === true ||
      topology.hasDeferredSceneData === true ||
      topology.msaaTemporal === true);
  host.syncVisibleSurfaceFrame(
    input.visibleSurface,
    input.deferredPath === true && canUse4Bgl,
    input.geometryLane,
    width,
    height,
    input.camera,
    needsTemporalUpload,
    invalidMotionObjectIds !== undefined && invalidMotionObjectIds.size > 0
      ? invalidMotionObjectIds
      : undefined,
  );
}

export function hasBoundStandardTexture(material: CachedMaterialRecord): boolean {
  return (
    material.baseColorTexId !== undefined ||
    material.normalTexId !== undefined ||
    material.metallicRoughnessTexId !== undefined ||
    material.emissiveTexId !== undefined ||
    material.occlusionTexId !== undefined
  );
}

export function isMaskedCustomMaterial(material: CachedMaterialRecord): boolean {
  return (
    material.masked ||
    material.canDiscard ||
    material.queue === 2346 ||
    material.queue === 2450 ||
    material.queue === 2489 ||
    material.queue === 2490
  );
}

export function lacksForwardScreenShadow(input: KernelStandardMaterialInput): boolean {
  return (
    (input.customShaderKey !== undefined && input.customScreenShadowShaderKey === undefined) ||
    (input.clearcoat ?? 0) > 0 ||
    (input.sheen ?? 0) > 0 ||
    (input.anisotropy ?? 0) > 0 ||
    (input.transmission ?? 0) > 0
  );
}

export function hasRenderableDebugLines(host: StandardRendererPassHost): boolean {
  return host.debugLineVertexCount > 0 && host.debugLineBuffer !== undefined;
}

export function canMergeDirectForwardOutput(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  output: {
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
  },
  host: StandardRendererPassHost,
): boolean {
  return (
    output.directTargetOutput &&
    input.directOutput === true &&
    output.outputColorFormats.length <= 1 &&
    input.outputDepthTextureId === undefined &&
    input.camera.hasTransmission !== true &&
    input.needOpaqueDepthSnapshot !== true &&
    input.needOpaqueColorSnapshot !== true &&
    !hasRenderableDebugLines(host)
  );
}

export function hasActiveGpuDrivenCpuPrep(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  vbRetained: boolean,
  clusterHadOverrides: boolean,
  vsmRetained: boolean,
): boolean {
  return (
    input.visibilityBuffer === true ||
    vbRetained ||
    (input.clusterLod !== undefined && input.clusterLod !== false) ||
    clusterHadOverrides ||
    isVirtualShadowMapOptionEnabled(input.virtualShadowMap) ||
    vsmRetained
  );
}

export function resolveRoundedScaledExtent(
  renderScale: number | undefined,
  width: number,
  height: number,
): [number, number] {
  const s =
    renderScale !== undefined && renderScale < 0.999
      ? Math.max(0.5, Math.min(1, Math.round(renderScale * 100) / 100))
      : 1;
  return [Math.max(1, Math.round(width * s)), Math.max(1, Math.round(height * s))];
}
