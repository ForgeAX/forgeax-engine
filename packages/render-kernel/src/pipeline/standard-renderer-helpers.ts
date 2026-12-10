// Internal pure packing, topology, texture-upload, and culling helpers for KernelStandardSceneRenderer.

import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type KernelAssetApi,
  type KernelTextureDesc,
  type RenderKernelExecutionTarget,
} from '../contract.js';
import {
  gpuTextureFormatToCode,
  isCompressedTextureFormat,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { CullId, MaterialId, TextureId, TextureOrTempId } from '../handles.js';
import { SCENE_DELTA_HEADER_BYTES, type SceneDeltaWriter } from '../scene-delta.js';
import { quantizeDistSqU16 } from '../scene-objects.js';
import { resolveBloomQualityLevel } from './bloom-kernels.js';
import { computePointShadowFaceMatricesReverseZ } from './csm-math.js';
import { ATMOSPHERE_SKY_FEATURE_NAME } from './features/atmosphere-sky-feature.js';
import { FEATURE_SCENE_VELOCITY } from './features/scene-velocity-feature.js';
import type { LensFlareConsumerKind } from './lens-post.js';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
} from './math.js';
import { packDirectOutputUniform, resolveOutputPremultipliedAlpha } from './output-effects.js';
import {
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  type KernelViewUniform,
  writeKernelMaterialUniform,
} from './shared-shaders.js';
import type { KernelStandardGraphTopology, KernelStandardPrepassMode } from './standard-graph.js';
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
  const parts: string[] = [];
  for (const f of features) {
    if (f.enabled !== false) parts.push(`${f.stage}:${f.name}`);
  }
  return parts.join(',');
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
  | 'hasChromaticAberration'
  | 'hasLensEffectsOutput'
  | 'hasBarrelDistortion'
  | 'hasLensFlare'
  | 'lensFlareConsumerKind'
  | 'lensFlarePortable'
  | 'hasMotionBlur'
> {
  const lens = input.camera.lensEffects;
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
    hasChromaticAberration: !directTargetOutput && (lens?.chromaticAberration ?? 0) > 0,
    hasLensEffectsOutput:
      !directTargetOutput &&
      ((lens?.vignetteIntensity ?? 0) > 0 || (lens?.grainIntensity ?? 0) > 0),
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
  readonly outputColorFormats: readonly GPUTextureFormat[];
  readonly hasExternalOutputTarget: boolean;
  readonly hasExternalDepthTarget: boolean;
  readonly hasBackgroundTexture: boolean;
  readonly hasStencil: boolean;
  readonly supportsDepth32FloatStencil8: boolean;
  readonly hasTransmission: boolean;
  readonly hasContactShadow: boolean;
  readonly hasOpaqueDepthSnapshot: boolean;
  readonly hasOpaqueColorSnapshot: boolean;
  readonly hasSingleLayerMedium?: boolean | undefined;
  readonly waterUnderwater?: boolean | undefined;
  readonly hasForwardOnlyDeferred?: boolean | undefined;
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
    features.some((f) => f.enabled !== false && f.name === 'kernel.subsurface-scatter');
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

function formatTopologyKeyString(
  topology: KernelStandardGraphTopology,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): string {
  return [
    topology.hdrFormat,
    topology.outputFormat,
    Number(topology.headless),
    Number(topology.compositeOnly === true),
    Number(topology.supportsCompute === true),
    Number(topology.forwardPrepass === true),
    topology.prepassMode,
    Number(topology.msaaTemporal === true),
    Number(topology.needsMsaaDepthResolve === true),
    Number(topology.hasVelocityFeature === true),
    Number(base.hasExternalOutputTarget),
    Number(base.directTargetOutput),
    Number(topology.directOutputMergedPass === true),
    base.outputColorFormats.join('+'),
    Number(base.hasExternalDepthTarget),
    Number(base.hasBackgroundTexture),
    Number(base.hasStencil),
    Number(base.supportsDepth32FloatStencil8),
    Number(base.hasTransmission),
    Number(topology.hasContactShadow === true),
    Number(base.hasOpaqueDepthSnapshot),
    Number(base.hasOpaqueColorSnapshot),
    Number(topology.supportsScene4Bgl),
    topology.hasShadowLight ? `1:${Number(base.hasStaticShadowLayer === true)}` : 0,
    topology.bloomFormat ?? topology.hdrFormat,
    Number(topology.bloomPrefilter === true),
    Number(topology.hasSkybox),
    Number(topology.hasTransparent),
    topology.sampleCount,
    Number(topology.aoEnabled === true),
    Number(topology.mrtGBuffer === true),
    Number(topology.compactGbuffer === true),
    Number(topology.compactGbufferChannels === true),
    Number(topology.deferredPath === true),
    Number(topology.deferredAo === true),
    Number(topology.deferredGtao === true),
    topology.deferredGtao === true
      ? `${Number(topology.deferredGtaoSpatialFilter)}:${Number(topology.deferredGtaoTemporalFilter)}:${Number(topology.deferredGtaoDownsample)}:${Number(topology.deferredGtaoUseNormals)}:${Number(topology.deferredGtaoCompute)}`
      : 0,
    Number(topology.deferredSsr === true),
    Number(topology.forwardPrepassDepth === true),
    Number(topology.forwardInlineSsr === true),
    Number(topology.forwardFullDepthSsao === true),
    topology.hzbMipCount,
    Number(topology.deferredSubsurface === true),
    Number(topology.hasForwardOnlyDeferred === true),
    Number(topology.hasDeferredSceneData === true),
    Number(topology.hasLabeledSceneDepth === true),
    Number(topology.deferredVisibleSurface === true),
    Number(topology.deferredVisibleSurfaceTwoPhase === true),
    Number(topology.opaqueHzbTwoPhase === true),
    topology.forwardScreenShadow === undefined
      ? 0
      : `${topology.forwardScreenShadow.format}:${Number(topology.forwardScreenShadow.neutral)}`,
    Number(topology.hasWaterSlw === true),
    Number(base.hasSingleLayerMedium === true),
    Number(base.waterUnderwater === true),
    Number(topology.hasUnderwaterPostProcess === true),
    Number(base.forwardPositionOnlyDepth !== false),
    topology.renderScale ?? 1,
    Number(topology.bloomEnabled),
    Number(topology.fxaaEnabled),
    Number(topology.hasChromaticAberration === true),
    Number(topology.hasLensEffectsOutput === true),
    Number(topology.hasBarrelDistortion === true),
    Number(topology.hasMotionBlur === true),
    topology.hasLensFlare === true
      ? `${topology.lensFlareConsumerKind ?? 'grade'}:${Number(topology.lensFlarePortable === true)}`
      : 0,
    Number(topology.hasDebugLines),
    Number(topology.hasUiOverlay),
    Number(topology.hasReadback),
    Number(topology.hasLdrReadback === true),
    topology.snapshotCopyCount ?? 0,
    topology.extraReadbackFormats?.join(',') ?? '',
    formatWaveBcdTopologyKeySuffix(topology),
    encodeFeatureTopologyKey(features),
  ].join(':');
}

function formatWaveBcdTopologyKeySuffix(topology: KernelStandardGraphTopology): string {
  const bcd = [
    topology.outputContract ?? 'v2',
    Number(topology.outputDither !== false),
    topology.outputColorSpace ?? 'srgb',
    Number(topology.premultipliedAlpha === true),
    Number(topology.hasColorLut === true),
    topology.bloomQuality ?? 5,
    topology.forwardScreenRoute ?? 'none',
    Number(topology.hasOpaqueFog === true),
    Number(topology.unfoggedOpaque === true),
    Number(topology.oitEnabled === true),
    Number(topology.hasPartialViewport === true),
    Number(topology.hasTypedShadowArrays === true),
    topology.csmArrayLayers ?? 0,
    topology.spotArrayLayers ?? 0,
    topology.pointCubeArrayLayers ?? 0,
    Number(topology.supportsCubeArrayDepth !== false),
    Number(topology.float16Filterable !== false),
    Number(topology.r16floatRenderable !== false),
    Number(topology.rg16floatRenderable !== false),
    Number(topology.rgba16floatRenderable !== false),
    Number(topology.supportsStorageTexture !== false),
    Number(topology.hasPlanarReflectionInline === true),
  ];
  return bcd.join('.');
}

function resolveForwardScreenRouteTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  activeScene: boolean,
  deferredPath: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): 'none' | 'route-a' | 'route-b' {
  if (effectiveForwardScreenShadow !== undefined) return 'route-a';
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
  compositeOnly: boolean,
  deferredPath: boolean,
  forwardPrepass: boolean,
  base: StandardTopologyBaseInput,
): {
  readonly effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'];
  readonly effectiveHasContactShadow: boolean;
} {
  if (compositeOnly) {
    return { effectiveForwardScreenShadow: undefined, effectiveHasContactShadow: false };
  }
  const canForwardDepth = !base.hasExternalDepthTarget && forwardPrepass;
  return {
    effectiveForwardScreenShadow: canForwardDepth ? base.forwardScreenShadow : undefined,
    effectiveHasContactShadow: deferredPath
      ? base.hasContactShadow
      : canForwardDepth && base.hasContactShadow,
  };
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
  const { effectiveForwardScreenShadow, effectiveHasContactShadow } =
    resolveEffectiveForwardShadowTopology(compositeOnly, deferredPath, forwardPrepass, base);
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
    !base.directTargetOutput && input.renderScale !== undefined && input.renderScale < 0.999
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
    forwardPrepassDepth: prepass.forwardPrepassDepth,
    forwardInlineSsr: forwardPost.forwardInlineSsr,
    forwardFullDepthSsao: forwardPost.forwardFullDepthSsao,
    hzbMipCount,
    ...(deferred.deferredSubsurface ? { deferredSubsurface: true } : {}),
    ...(deferred.hasForwardOnlyDeferred ? { hasForwardOnlyDeferred: true } : {}),
    ...(deferred.hasDeferredSceneData ? { hasDeferredSceneData: true } : {}),
    ...(prepass.hasLabeledSceneDepth ? { hasLabeledSceneDepth: true } : {}),
    deferredVisibleSurface: deferred.deferredVisibleSurface,
    deferredVisibleSurfaceTwoPhase: deferred.deferredVisibleSurfaceTwoPhase,
    ...(opaqueHzbTwoPhase ? { opaqueHzbTwoPhase: true } : {}),
    ...(effectiveForwardScreenShadow === undefined
      ? { forwardScreenShadow: undefined }
      : { forwardScreenShadow: effectiveForwardScreenShadow }),
    ...(hasWaterSlw ? { hasWaterSlw: true } : {}),
    ...(featureFlags.hasUnderwaterPostProcess ? { hasUnderwaterPostProcess: true } : {}),
    ...(base.forwardPositionOnlyDepth === undefined
      ? {}
      : { forwardPositionOnlyDepth: base.forwardPositionOnlyDepth }),
    ...(renderScale === undefined ? {} : { renderScale }),
    bloomEnabled: !base.directTargetOutput && input.camera.bloom?.enabled === true,
    bloomPrefilter: (input.camera.bloom?.threshold ?? 1.0) >= 0,
    ...(base.bloomFormat === undefined ? {} : { bloomFormat: base.bloomFormat }),
    fxaaEnabled: !base.directTargetOutput && input.camera.fxaa === true,
    ...forwardPost.lensTopo,
    surfaceWidth: input.width,
    surfaceHeight: input.height,
    hasReadback: input.readbackTicketId !== undefined,
    hasHdrReadback: input.hdrReadbackTicketId !== undefined,
    hasLdrReadback: input.ldrReadbackTicketId !== undefined,
    snapshotCopyCount: input.snapshotCopies?.length ?? 0,
    extraReadbackFormats: input.extraReadbacks?.map((r) => r.format),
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
  const i32 = new Int32Array(f.buffer, f.byteOffset, f.length);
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
    const px = agxPoly(
      0.856627153315983 * r2020x + 0.0951212405381588 * r2020y + 0.0482516061458583 * r2020z,
    );
    const py = agxPoly(
      0.137318972929847 * r2020x + 0.761241990602591 * r2020y + 0.101439036467562 * r2020z,
    );
    const pz = agxPoly(
      0.11189821299995 * r2020x + 0.0767994186031903 * r2020y + 0.811302368396859 * r2020z,
    );
    const ox =
      Math.max(0, 1.1271005818144368 * px - 0.11060664309660323 * py - 0.016493938717834573 * pz) **
      2.2;
    const oy =
      Math.max(0, -0.1413297634984383 * px + 1.157823702216272 * py - 0.016493938717834257 * pz) **
      2.2;
    const oz =
      Math.max(0, -0.14132976349843826 * px - 0.11060664309660294 * py + 1.2519364065950405 * pz) **
      2.2;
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
  },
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
  // point_shadows: up to four cube-shadow casters, each [light index or -1, first atlas slot,
  // near, far]. Other per-light data lives in the light rows.
  for (let slot = 0; slot < MAX_POINT_SHADOW_CASTERS; slot++) {
    const cast = pointShadows?.[slot];
    f[140 + slot * 4] = cast?.lightIndex ?? -1;
    f[141 + slot * 4] = cast?.baseSlot ?? 0;
    f[142 + slot * 4] = cast?.near ?? 0;
    f[143 + slot * 4] = cast?.far ?? 0;
  }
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
    input.camera.clipCaps === true &&
    (input.camera.clippingPlane !== undefined || input.camera.clippingPlane1 !== undefined);
  f[viewMatOffset + 22] = clipCapsActive ? 1.0 : 0.0;
  f[viewMatOffset + 23] = isCameraProjOrtho(input.camera.proj) ? 1.0 : 0.0;
  const viewportPacked =
    ((Math.max(1, input.width | 0) & 0xffff) | ((Math.max(1, input.height | 0) & 0xffff) << 16)) >>>
    0;
  // view_flags: [render flags, packed viewport, bitcast(surfaceMipBias), 0] at 180..183.
  const u32 = new Uint32Array(f.buffer, f.byteOffset, f.length);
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
  u32[viewMatOffset + 27] = 0;
  packPointShadowBiasUniform(f, viewMatOffset + 28, input.lights, pointShadows);
  packSpotShadowUniforms(f, spotShadows, activeCascadeVps, atlasCols, atlasRows);
  // Floats 356..371 are cloud_shadow_origin/right/up/dir (packed by renderer when active).
  // Canonical non-GI tail starts at float 372 (total 480 floats = 1920 bytes).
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
      f[envSkyShOffset + 27] = 1.0; // flag: valid L2 SkyShPolynomial
    } else {
      f.fill(0, envSkyShOffset, envSkyShOffset + 28);
    }
  }
  const invViewProjOffset = 404;
  if (f.length >= invViewProjOffset + 16) {
    kernelMat4Invert(input.camera.viewProj, INV_VIEW_PROJ_SCRATCH);
    f.set(INV_VIEW_PROJ_SCRATCH, invViewProjOffset);
  }
  const atmoAerialOffset = 420;
  packAtmosphereAerialUniform(f, atmoAerialOffset, input.atmosphereAerial);
  const directOutOffset = 448;
  if (f.length >= directOutOffset + 4) {
    packViewDirectOutputUniform(
      f,
      directOutOffset,
      input,
      directOutputModePlusOne,
      directOutputEncodeSrgb,
      tailExtras,
    );
  }
  packForwardSsrViewUniform(f, 452, input, forwardSsrUniform);
  packShadowPcssViewUniform(f, 476, shadowLight);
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
  const camFar =
    input.camera.far !== undefined && input.camera.far > camNear ? input.camera.far : 100;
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
  f[offset + 2] = 0;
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

function packPhysicalMaterialParams(input: KernelStandardMaterialInput, out: Float32Array): void {
  out[15] = input.sheen ?? 0.0;
  out[24] = input.clearcoat ?? 0.0;
  out[25] = input.clearcoatRoughness ?? 0.0;
  out[26] = input.sheenRoughness ?? 1.0;
  out[27] = input.ior ?? 1.5;
  out[28] = input.sheenColor?.[0] ?? 0.0;
  out[29] = input.sheenColor?.[1] ?? 0.0;
  out[30] = input.sheenColor?.[2] ?? 0.0;
  out[31] = input.transmission ?? 0.0;
  out[32] = input.anisotropy ?? 0.0;
  out[33] = input.anisotropyRotation ?? 0.0;
  out[34] = input.specularIntensity ?? 1.0;
  out[35] = input.bumpScale ?? 0.0;
  if (out.length >= 40) {
    out[36] = input.specularColor?.[0] ?? 1.0;
    out[37] = input.specularColor?.[1] ?? 1.0;
    out[38] = input.specularColor?.[2] ?? 1.0;
    out[39] = 0.0;
  }
  if (out.length >= 76) {
    out[68] = input.thickness ?? 0.0;
    const attenDist = input.attenuationDistance;
    out[69] =
      attenDist !== undefined && Number.isFinite(attenDist) && attenDist > 0 ? attenDist : 0.0;
    out[70] = input.transmissionTextureScale ?? 1.0;
    out[71] = input.thicknessTextureScale ?? 1.0;
    out[72] = input.attenuationColor?.[0] ?? 1.0;
    out[73] = input.attenuationColor?.[1] ?? 1.0;
    out[74] = input.attenuationColor?.[2] ?? 1.0;
    out[75] = 0.0;
  }
  if (out.length >= 80) {
    const sssMm = input.subsurfaceProfileMm;
    const sssMask = input.subsurfaceScatterMask ?? 0.0;
    if (sssMm !== undefined && sssMask > 0.1) {
      out[76] = Math.min(1, Math.max(0, (sssMm[0] ?? 0) / 12));
      out[77] = Math.min(1, Math.max(0, (sssMm[1] ?? 0) / 12));
      out[78] = Math.min(1, Math.max(0, (sssMm[2] ?? 0) / 12));
      out[79] = Math.min(1, Math.max(0, sssMask));
    } else {
      out[76] = 0;
      out[77] = 0;
      out[78] = 0;
      out[79] = 0;
    }
  }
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
    (input.hasBumpMap === true ? 16384 : 0) |
    (input.hasAlphaTexture === true ? 32768 : 0) |
    (alphaCh << 16)
  );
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
  packPhysicalMaterialParams(input, out);
  const clipPlanes = input.clippingPlanes;
  if (clipPlanes !== undefined && clipPlanes.length > 0 && out.length >= 68) {
    const cnt = Math.min(6, clipPlanes.length);
    out[40] = cnt;
    out[41] = input.clippingIntersection === true ? 1.0 : 0.0;
    out[42] = input.clipShadows === true ? 1.0 : 0.0;
    out[43] = 0.0;
    for (let i = 0; i < cnt; i++) {
      const p = clipPlanes[i];
      if (p !== undefined) {
        out[44 + i * 4] = p[0];
        out[44 + i * 4 + 1] = p[1];
        out[44 + i * 4 + 2] = p[2];
        out[44 + i * 4 + 3] = p[3];
      }
    }
  } else if (out.length >= 44) {
    out[40] = 0;
    out[41] = 0;
    out[42] = 0;
    out[43] = 0;
  }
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
  const scale = cascadeCount === 1 ? 1 : (c + 1) / cascadeCount;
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
