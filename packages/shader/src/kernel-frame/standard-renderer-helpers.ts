import { MOBILE_PCF3 } from '../kernel/forward-pass-variant.js';
import {
  canUseStandardOpaquePbr,
  needsForwardInDeferred,
  usesTransparentOutput,
} from './standard-material-features.js';

export { needsForwardInDeferred };

import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
import type { CachedMaterialRecord } from './standard-renderer-resources.js';
// Internal pure packing, topology, texture-upload, and culling helpers for KernelStandardSceneRenderer.

import { resolveBloomQualityLevel } from './bloom-kernels.js';
import { computePointShadowFaceMatricesReverseZ } from './csm-math.js';
import {
  ATMOSPHERE_SKY_FEATURE_NAME,
  FEATURE_SCENE_VELOCITY,
  invokeLightShaftFeatureView,
  isVirtualShadowMapOptionEnabled,
  LIGHT_SHAFT_OCCLUSION_FEATURE_NAME,
} from './feature-keys.js';
import {
  resolveAtmosphereSunLightIndex,
  resolveFrameGroundSolarTransmittance,
} from './ground-solar.js';
import type { KernelRenderFeature } from './kernel-interfaces.js';
import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type KernelAssetApi,
  type KernelCullParams,
  type KernelCullSummary,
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
  isDirectionalShadowCaster,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  normalizeSceneScale,
  projectionFar,
  resolveRenderScaledExtent,
} from './math.js';
import { packDirectOutputUniform, resolveOutputPremultipliedAlpha } from './output-effects.js';
import {
  commitScenePublication,
  type KernelScenePublication,
  SCENE_DELTA_HEADER_BYTES,
  type SceneDeltaWriter,
} from './scene-delta.js';
import {
  type KernelSceneObjects,
  type MutableTranslucencyCountAccumulator,
  quantizeDistSqU16,
} from './scene-objects.js';
import type { KernelSceneSource } from './scene-source.js';
import { extractFrustumPlanes } from './shadow-cache.js';
import {
  dielectricReflectance,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
  type KernelViewUniform,
  materialMipBias,
  VIEW_ATMOSPHERE_OFFSET,
  VIEW_SHADOW_PCSS_OFFSET,
  writeKernelMaterialUniform,
} from './shared-shaders.js';
import type {
  KernelStandardGraphTopology,
  KernelStandardPrepassMode,
} from './standard-graph-passes.js';
import {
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
  topology?: KernelStandardGraphTopology,
): string {
  const len = features.length;
  if (len === 0) return '';
  let out = '';
  for (let i = 0; i < len; i++) {
    const f = features[i];
    if (f === undefined || f.enabled === false) continue;
    if (out.length > 0) out += ',';
    out += f.stage;
    out += ':';
    out += f.name;
    if (topology !== undefined && f.topologyKey !== undefined) {
      out += '(';
      out += f.topologyKey(topology);
      out += ')';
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
  const arrayLayerCount = Math.max(
    1,
    input.arrayLayerCount ?? (input.textureBindingViewDimension === 'cube' ? 6 : 1),
  );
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
    (input.camera.outputEffects?.temperature ?? 6500) !== 6500 ||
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
  readonly nativeUi?: 'compositor' | 'texture' | undefined;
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
  readonly forwardScreenShadow?: KernelStandardGraphTopology['forwardScreenShadow'];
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
  readonly maxColorAttachmentBytesPerSample?: number | undefined;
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
  if (f.enabled === false) return false;
  if (f.needsResolvedDepth !== undefined) return f.needsResolvedDepth;
  // Preserve implicit inputs for features that have not declared their depth contract.
  return (
    f.name.includes('decal') ||
    f.name.includes('gtao') ||
    f.name.includes('dof') ||
    f.name.includes('ssr') ||
    f.name.includes('volumetric') ||
    f.name.includes('fog') ||
    f.name.includes('atmosphere') ||
    f.name.includes('cloud') ||
    f.name.includes('water') ||
    f.name.includes('planar')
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
    features.some(
      (f) =>
        f.enabled !== false &&
        (f.name.includes('temporalUpscaler') ||
          f.name.includes('temporal-upscaler') ||
          f.name.includes('taa')),
    );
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

export function resolveDeferredGbufferBytesPerSample(
  hdrFormat: GPUTextureFormat,
  compact: boolean,
  withSubsurface: boolean,
  withCompactChannels: boolean,
  withTemporal: boolean,
  rgba16floatRenderable = true,
): number {
  const hdrBytes = hdrFormat === 'rgba16float' ? 8 : 4;
  const temporalBytes = withTemporal
    ? hdrFormat === 'rgba8unorm' || !rgba16floatRenderable
      ? 4
      : 8
    : 0;
  if (compact) {
    return hdrBytes + 16 + (withCompactChannels ? 4 : 0) + temporalBytes;
  }
  return hdrBytes + 28 + (withSubsurface ? 4 : 0) + temporalBytes;
}

function resolveEffectiveDeferredCompactBudget(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deferredPath: boolean,
): { readonly compactGbuffer: boolean; readonly compactGbufferChannels: boolean } {
  const requestedCompact = input.compactGbuffer === true;
  const requestedChannels = input.compactGbufferChannels === true;
  const maxBytes = base.maxColorAttachmentBytesPerSample;
  if (!deferredPath || maxBytes === undefined) {
    return {
      compactGbuffer: requestedCompact,
      compactGbufferChannels: requestedCompact && requestedChannels,
    };
  }
  const hasTemporalFeature = features.some(
    (f) =>
      f.enabled !== false &&
      (f.name.includes('temporalUpscaler') ||
        f.name.includes('temporal-upscaler') ||
        f.name.includes('taa')),
  );
  const withTemporal =
    input.deferredSsr?.enabled === true ||
    input.visibleSurface !== undefined ||
    (base.hasForwardOnlyDeferred === true && hasTemporalFeature);
  const fullSubsurface =
    features.some((f) => f.enabled !== false && f.name === 'kernel.subsurface-scatter') ||
    base.hasFullDeferredContextY === true;
  const fullBytes = resolveDeferredGbufferBytesPerSample(
    base.hdrFormat,
    false,
    fullSubsurface,
    false,
    withTemporal,
    base.rgba16floatRenderable !== false,
  );
  const compactGbuffer = requestedCompact || fullBytes > maxBytes;
  if (!compactGbuffer || !requestedChannels) {
    return { compactGbuffer, compactGbufferChannels: false };
  }
  const compactWithChannelsBytes = resolveDeferredGbufferBytesPerSample(
    base.hdrFormat,
    true,
    false,
    true,
    withTemporal,
    base.rgba16floatRenderable !== false,
  );
  return {
    compactGbuffer: true,
    compactGbufferChannels: compactWithChannelsBytes <= maxBytes,
  };
}

function normalizeAoLevels(levels: number | undefined): 1 | 2 | 3 | undefined {
  return levels === 1 || levels === 2 || levels === 3 ? levels : undefined;
}

function resolveDeferredGtaoTopology(
  dao: KernelStandardFrameInput['deferredAo'],
  deferredAo: boolean,
  supportsCompute: boolean,
) {
  const deferredGtao = deferredAo && dao?.method === 'gtao';
  if (!deferredGtao) {
    return {
      deferredGtao: false,
      deferredGtaoSpatialFilter: undefined,
      deferredGtaoTemporalFilter: undefined,
      deferredGtaoDownsample: undefined,
      deferredGtaoUseNormals: undefined,
      deferredGtaoCompute: undefined,
    };
  }
  return {
    deferredGtao: true,
    deferredGtaoSpatialFilter: dao?.spatialFilter !== false,
    deferredGtaoTemporalFilter: dao?.temporalFilter !== false,
    deferredGtaoDownsample: dao?.downsample === true,
    deferredGtaoUseNormals: dao?.useNormals === true,
    deferredGtaoCompute: dao?.execution === 'fragment' ? false : supportsCompute,
  };
}

function resolveDeferredTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deferredPath: boolean,
  supportsCompute: boolean,
  compactGbuffer: boolean,
) {
  const deferredAo = deferredPath && input.deferredAo?.enabled === true;
  const gtao = resolveDeferredGtaoTopology(input.deferredAo, deferredAo, supportsCompute);
  const deferredSsr = deferredPath && input.deferredSsr?.enabled === true;
  const deferredSubsurface =
    deferredPath &&
    (features.some((f) => f.enabled !== false && f.name === 'kernel.subsurface-scatter') ||
      (!compactGbuffer && base.hasFullDeferredContextY === true));
  const hasForwardOnlyDeferred = deferredPath && base.hasForwardOnlyDeferred === true;
  const hasDeferredSceneData =
    hasForwardOnlyDeferred &&
    features.some(
      (f) =>
        f.enabled !== false &&
        (f.name.includes('temporalUpscaler') ||
          f.name.includes('temporal-upscaler') ||
          f.name.includes('taa')),
    );
  const deferredVisibleSurface = deferredPath && input.visibleSurface !== undefined;
  const deferredVisibleSurfaceTwoPhase = deferredVisibleSurface && input.geometryLane !== 'direct';
  return {
    deferredAo,
    deferredAoLevels: deferredAo ? normalizeAoLevels(input.deferredAo?.levels) : undefined,
    ...gtao,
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

function resolveForwardAoTopology(
  fwdAoCfg: KernelStandardFrameInput['forwardFullDepthSsao'],
  forwardFullDepthSsao: boolean,
  supportsCompute: boolean,
) {
  const forwardAoLevels = forwardFullDepthSsao ? normalizeAoLevels(fwdAoCfg?.levels) : undefined;
  const forwardGtao = forwardFullDepthSsao && fwdAoCfg?.method === 'gtao';
  if (!forwardGtao) {
    return {
      forwardAoLevels,
      forwardGtao: false,
      forwardGtaoSpatialFilter: undefined,
      forwardGtaoTemporalFilter: undefined,
      forwardGtaoDownsample: undefined,
      forwardGtaoCompute: undefined,
    };
  }
  return {
    forwardAoLevels,
    forwardGtao: true,
    forwardGtaoSpatialFilter: fwdAoCfg?.spatialFilter !== false,
    forwardGtaoTemporalFilter: fwdAoCfg?.temporalFilter !== false,
    forwardGtaoDownsample: fwdAoCfg?.downsample === true,
    forwardGtaoCompute: fwdAoCfg?.execution === 'fragment' ? false : supportsCompute,
  };
}

function resolveForwardScreenSurfaceAo(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  forwardBase: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): {
  readonly forwardPostBase: boolean;
  readonly forwardFullDepthSsao: boolean;
  readonly routeAAo: boolean;
} {
  const forwardPostBase = forwardBase && effectiveForwardScreenShadow === undefined;
  const routeAAo =
    forwardBase &&
    effectiveForwardScreenShadow !== undefined &&
    input.forwardScreenShadow?.ambientOcclusion === true;
  return {
    forwardPostBase,
    forwardFullDepthSsao: forwardPostBase && input.forwardFullDepthSsao?.enabled === true,
    routeAAo,
  };
}

function resolveForwardPostTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  compositeOnly: boolean,
  deferredPath: boolean,
  forwardPrepass: boolean,
  sampleCount: 1 | 4,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
  deferredCompact: { readonly compactGbuffer: boolean; readonly compactGbufferChannels: boolean },
) {
  const forwardBase = forwardPrepass && !compositeOnly && !base.directTargetOutput && !deferredPath;
  const { forwardPostBase, forwardFullDepthSsao, routeAAo } = resolveForwardScreenSurfaceAo(
    input,
    forwardBase,
    effectiveForwardScreenShadow,
  );
  const forwardAo = resolveForwardAoTopology(
    input.forwardFullDepthSsao,
    forwardFullDepthSsao || routeAAo,
    base.supportsCompute === true,
  );
  const aoEnabled = forwardPostBase && !forwardFullDepthSsao && input.camera.ao?.enabled === true;
  const forwardInlineSsr = forwardPostBase && input.forwardInlineSsr?.enabled === true;
  // Retire legacy Forward `mrtGBuffer` SSR: never enable MRT GBuffer for Forward SSR.
  const mrtGBuffer =
    forwardPostBase &&
    !forwardInlineSsr &&
    sampleCount === 1 &&
    base.supportsScene4Bgl &&
    input.mrtGBuffer === true;
  const compactGbuffer = deferredPath
    ? deferredCompact.compactGbuffer
    : mrtGBuffer && input.compactGbuffer === true;
  const compactGbufferChannels = deferredPath && deferredCompact.compactGbufferChannels;
  const rawLensTopo = resolveLensPostTopology(input, base.directTargetOutput);
  // On 4x MSAA with `forwardPrepass: false`, motion blur has no resolved depth source so drop it.
  const lensTopo =
    !forwardPrepass && sampleCount === 4 && rawLensTopo.hasMotionBlur === true
      ? { ...rawLensTopo, hasMotionBlur: false }
      : rawLensTopo;
  return {
    forwardFullDepthSsao,
    ...forwardAo,
    aoEnabled,
    mrtGBuffer,
    compactGbuffer,
    compactGbufferChannels,
    forwardInlineSsr,
    lensTopo,
  };
}

// The full view must exist before opaque shading. A shadow map sampled directly
// by the material and late readers of the completed opaque depth do not qualify.
function requiresPreOpaqueDepth(t: KernelStandardGraphTopology, includeInlineSsr = true): boolean {
  return (
    t.forwardScreenShadow !== undefined ||
    t.forwardScreenRoute === 'route-b' ||
    t.hwrtDirectionalShadow === true ||
    t.hasContactShadow === true ||
    t.forwardFullDepthSsao === true ||
    (includeInlineSsr && t.forwardInlineSsr === true)
  );
}

// Graph emission and the opaque PSO must agree on whether depth is already seeded.
export function resolveForwardVisibility(
  t: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  prepassMode: KernelStandardPrepassMode,
) {
  const single = t.sampleCount !== 4;
  const early = t.forwardPrepass === true || requiresPreOpaqueDepth(t);
  let retest = false;
  if (single) {
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (f !== undefined && f.enabled !== false && f.stage === 'after-opaque-visible') {
        retest = true;
        break;
      }
    }
  }
  return {
    hasOcclusionRetest: retest && !early,
    prepassOcclusionRetest: retest && early && prepassMode === 'single-sample',
    forwardTwoPhaseHzb:
      single &&
      !retest &&
      !early &&
      t.opaqueHzbTwoPhase === true &&
      t.supportsScene4Bgl &&
      !t.directTargetOutput &&
      !t.hasExternalDepthTarget,
  };
}

function requiresResolvedDepth(
  t: KernelStandardGraphTopology,
  flags: ReturnType<typeof resolveFeatureTopologyFlags>,
  early: boolean,
  msaaTemporal: boolean,
  velocity: boolean,
): boolean {
  // An MSAA attachment cannot supply an ordinary single-sample depth binding.
  // Compute SSR can seed its pyramid directly from the multisampled depth.
  return (
    early ||
    t.aoEnabled === true ||
    msaaTemporal ||
    velocity ||
    flags.hasScreenDepthFeature ||
    t.hasOpaqueDepthSnapshot === true ||
    (!t.supportsScene4Bgl && t.hasOpaqueFog === true) ||
    t.hasMotionBlur === true ||
    t.hasDebugLines === true ||
    (t.forwardInlineSsr === true && !(t.supportsCompute ?? t.supportsScene4Bgl))
  );
}

function canScheduleForwardPrepass(t: KernelStandardGraphTopology): boolean {
  return (
    !t.compositeOnly &&
    !t.directTargetOutput &&
    !t.deferredPath &&
    !t.hasExternalDepthTarget &&
    t.forwardPrepass !== false
  );
}

function forcesForwardPrepass(t: KernelStandardGraphTopology): boolean {
  // Raw kernel callers omitting the policy retain their previous device default.
  return (
    t.forwardPrepass === true ||
    (t.forwardPrepass === undefined && t.supportsScene4Bgl && t.forwardPositionOnlyDepth !== false)
  );
}

export function resolveStandardPrepassPlan(
  t: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  flags = resolveFeatureTopologyFlags(
    t.compositeOnly === true,
    t.directTargetOutput === true,
    features,
  ),
) {
  const eligible = canScheduleForwardPrepass(t);
  const msaa = t.sampleCount === 4;
  const velocity = t.hasVelocityFeature ?? flags.hasVelocityFeature;
  const msaaTemporal =
    eligible &&
    msaa &&
    t.supportsScene4Bgl &&
    (t.msaaTemporal ?? (flags.hasTemporalFeature || t.hasMotionBlur === true));
  const early = requiresPreOpaqueDepth(t, false);
  const resolve = msaa && requiresResolvedDepth(t, flags, early, msaaTemporal, velocity);
  const force = forcesForwardPrepass(t);
  const required = force || early || t.forwardInlineSsr === true || velocity || resolve;
  const prepassMode: KernelStandardPrepassMode =
    !eligible || !required
      ? 'none'
      : !msaa
        ? 'single-sample'
        : t.supportsScene4Bgl
          ? 'msaa-native'
          : 'msaa-center-only';
  return {
    msaaTemporal,
    prepassMode,
    needsMsaaDepthResolve: prepassMode === 'msaa-native' && (t.needsMsaaDepthResolve ?? resolve),
    hasLabeledSceneDepth: prepassMode === 'single-sample' && velocity,
    forwardPrepassDepth: prepassMode !== 'none',
  };
}

function topologyPostVariantKey(topology: KernelStandardGraphTopology): string {
  const gtaoDownsample =
    topology.deferredGtao === true
      ? (topology.deferredGtaoDownsample ?? 0)
      : topology.forwardGtao === true
        ? (topology.forwardGtaoDownsample ?? 0)
        : 0;
  const lensFlare =
    topology.hasLensFlare === true ? (topology.lensFlareConsumerKind ?? 'grade') : '';
  const ao = topology.forwardSsaoScale;
  const scaled = ao === undefined ? '' : `:ssao-${ao}`;
  const aoLevels = topology.deferredAoLevels ?? topology.forwardAoLevels;
  const levelsTag = aoLevels === undefined ? '' : `:aol-${aoLevels}`;
  const fwdGtaoTag =
    topology.forwardGtao === true
      ? `:fgtao-${Number(topology.forwardGtaoSpatialFilter !== false)}${Number(topology.forwardGtaoTemporalFilter !== false)}${Number(topology.forwardGtaoCompute === true)}`
      : '';
  const velPolicyTag = `${topology.velocityOutputPass ?? ''}:${Number(topology.computeAoBeforeBasePass === true)}${Number(topology.selectiveBasePassOutputs === true)}${Number(topology.dbufferDecals === true)}${Number(topology.virtualTexturing === true)}${Number(topology.stencilLodDither === true)}`;
  return `${gtaoDownsample}:${topology.forwardScreenShadow?.sceneReceiver ? 'scene' : (topology.forwardScreenShadow?.format ?? '')}:${lensFlare}${scaled}${levelsTag}${fwdGtaoTag}:${velPolicyTag}`;
}

function topologyShadowArrayKey(topology: KernelStandardGraphTopology): string {
  return `${topology.csmArrayLayers ?? 0}:${topology.spotArrayLayers ?? 0}:${topology.pointCubeArrayLayers ?? 0}`;
}

function formatTopologyKeyString(
  topology: KernelStandardGraphTopology,
  base: StandardTopologyBaseInput,
  featureKey: string,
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
    (Number(topology.nativeUi === 'compositor') << 19) |
    (Number(topology.nativeUi === 'texture') << 20) |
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
    (Number(topology.hwrtDirectionalShadow === true) << 17) |
    (Number(topology.forwardPrepass === 'auto') << 18) |
    (Number(topology.forwardPrepass === false) << 19) |
    (Number(topology.planarDepthPrefilter === true) << 20) |
    (Number(topology.cloudDirect === true) << 21) |
    (Number(topology.waterPossiblyIntersecting === true) << 22) |
    (Number(topology.cloudReflection === true) << 23);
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
  return `${topology.hdrFormat}:${topology.outputFormat}:${topology.prepassMode}:${outFmts}:${topology.bloomFormat ?? topology.hdrFormat}:${topology.sampleCount}:${topology.hzbMipCount}:${topology.fixedSceneScale ? 'fixed' : ''}${topology.renderScale ?? 1}:${topology.snapshotCopyCount ?? 0}:${rbFmts}:${topologyPostVariantKey(topology)}:${topology.outputContract ?? 'v2'}:${topology.outputColorSpace ?? 'srgb'}:${topology.bloomQuality ?? 5}:${topology.bloomGaussianTier ?? ''}:${topology.forwardScreenRoute ?? 'none'}:${topologyShadowArrayKey(topology)}:${b0}:${b1}:${b2}:${featureKey}`;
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
    bloomGaussianTier: input.camera.bloom?.gaussianTier,
    ...(hasPartialViewport ? { hasPartialViewport: true } : {}),
    ...(rawMipBias !== undefined && Number.isFinite(rawMipBias)
      ? { surfaceMipBias: rawMipBias }
      : {}),
  };
}

function usesDirectCloudRendering(
  camera: KernelStandardFrameInput['camera'],
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return (
    (camera.skipTemporal === true || isStandardCameraOrtho(camera)) &&
    features.some((f) => f.enabled !== false && f.name === 'kernel.volumetric-cloud')
  );
}

function needsOpaqueFog(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deferredPath: boolean,
  shaftOcclusion: boolean,
  hasAboveWaterSlw: boolean,
): boolean {
  const aerialAtmoFeature = features.find(
    (f) => f.name === `${ATMOSPHERE_SKY_FEATURE_NAME}.aerial`,
  );
  const hasFullAtmoFeature =
    features.some((f) => f.enabled !== false && f.name === ATMOSPHERE_SKY_FEATURE_NAME) &&
    (aerialAtmoFeature === undefined || aerialAtmoFeature.enabled !== false);
  const hasAnalyticFog = input.fog !== undefined && input.fog.mode !== 'none';
  // Vertex fog cannot sample the mask produced after opaque geometry, and above-water SLW
  // must refract pre-fog SceneWithoutWater opaque color before fullscreen fog runs over water.
  return (
    hasFullAtmoFeature || (hasAnalyticFog && (deferredPath || shaftOcclusion || hasAboveWaterSlw))
  );
}

function resolveWaveBcdTopologyExtras(
  shaftOcclusion: boolean,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  compositeOnly: boolean,
  deferredPath: boolean,
  effectiveForwardScreenShadow: StandardTopologyBaseInput['forwardScreenShadow'],
): Partial<KernelStandardGraphTopology> {
  const activeScene = !compositeOnly && !base.directTargetOutput;
  const cloudDirect = activeScene && usesDirectCloudRendering(input.camera, features);
  const hasAboveWaterSlw =
    !base.directTargetOutput && input.hasWaterSlw === true && input.waterUnderwater !== true;
  const hasOpaqueFog =
    activeScene && needsOpaqueFog(input, features, deferredPath, shaftOcclusion, hasAboveWaterSlw);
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
    forwardScreenRoute,
    ...(cloudDirect ? { cloudDirect: true } : {}),
    ...(cloudDirect && input.camera.skipTemporal ? { cloudReflection: true } : {}),
    ...(hasAboveWaterSlw &&
    input.waterPossiblyIntersecting &&
    !cloudDirect &&
    features.some((f) => f.enabled !== false && f.installBeforeWater)
      ? { waterPossiblyIntersecting: true }
      : {}),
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

function standardSceneScale(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
): number | undefined {
  return (!base.directTargetOutput || !base.hasExternalOutputTarget) &&
    input.renderScale !== undefined &&
    input.renderScale < 0.999
    ? normalizeSceneScale(input.renderScale, input.fixedSceneScale)
    : undefined;
}

function inlineReflectionMipCount(
  input: Pick<KernelStandardFrameInput, 'width' | 'height'>,
  scaleFactor = 1,
): number {
  const scaledW = Math.max(1, Math.round(input.width * scaleFactor));
  const scaledH = Math.max(1, Math.round(input.height * scaleFactor));
  return Math.max(1, Math.floor(Math.log2(Math.max(scaledW, scaledH))) + 1);
}

function prepareLightShaftTopology(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  compositeOnly: boolean,
) {
  let shaftKey = '';
  let shaftOcclusion = false;
  const directOutput = base.directTargetOutput || !!input.directOutput || compositeOnly;
  for (let i = 0; i < features.length; i++) {
    const feature = features[i];
    if (!feature || feature.enabled === false) continue;
    const key = invokeLightShaftFeatureView(feature, input.camera, directOutput);
    if (key !== undefined) {
      shaftKey += `:${key}`;
      if (!key) continue;
    }
    if (feature.name === LIGHT_SHAFT_OCCLUSION_FEATURE_NAME) shaftOcclusion = true;
  }
  return { shaftKey, shaftOcclusion };
}

type MutableStandardGraphTopology = {
  -readonly [K in keyof KernelStandardGraphTopology]: KernelStandardGraphTopology[K];
};

function applyDeferredTopologyFields(
  view: MutableStandardGraphTopology,
  deferred: ReturnType<typeof resolveDeferredTopology>,
): void {
  if (deferred.deferredAoLevels !== undefined) view.deferredAoLevels = deferred.deferredAoLevels;
  if (deferred.deferredGtao) view.deferredGtao = true;
  if (deferred.deferredGtaoSpatialFilter !== undefined) {
    view.deferredGtaoSpatialFilter = deferred.deferredGtaoSpatialFilter;
  }
  if (deferred.deferredGtaoTemporalFilter !== undefined) {
    view.deferredGtaoTemporalFilter = deferred.deferredGtaoTemporalFilter;
  }
  if (deferred.deferredGtaoDownsample !== undefined) {
    view.deferredGtaoDownsample = deferred.deferredGtaoDownsample;
  }
  if (deferred.deferredGtaoUseNormals !== undefined) {
    view.deferredGtaoUseNormals = deferred.deferredGtaoUseNormals;
  }
  if (deferred.deferredGtaoCompute !== undefined) {
    view.deferredGtaoCompute = deferred.deferredGtaoCompute;
  }
  if (deferred.deferredSubsurface) view.deferredSubsurface = true;
  if (deferred.hasForwardOnlyDeferred) view.hasForwardOnlyDeferred = true;
  if (deferred.hasDeferredSceneData) view.hasDeferredSceneData = true;
}

function applyForwardTopologyFields(
  view: MutableStandardGraphTopology,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  forwardPost: ReturnType<typeof resolveForwardPostTopology>,
  hasScreenShadow: boolean,
  opaqueHzbTwoPhase: boolean,
  hasWaterSlw: boolean,
  hasUnderwaterPostProcess: boolean,
  forwardPositionOnlyDepth: boolean | undefined,
  renderScale: number | undefined,
  bloomFormat: GPUTextureFormat | undefined,
): void {
  if (forwardPost.compactGbufferChannels) view.compactGbufferChannels = true;
  if (forwardPost.forwardAoLevels !== undefined) {
    view.forwardAoLevels = forwardPost.forwardAoLevels;
  }
  if (forwardPost.forwardGtao) view.forwardGtao = true;
  if (forwardPost.forwardGtaoSpatialFilter !== undefined) {
    view.forwardGtaoSpatialFilter = forwardPost.forwardGtaoSpatialFilter;
  }
  if (forwardPost.forwardGtaoTemporalFilter !== undefined) {
    view.forwardGtaoTemporalFilter = forwardPost.forwardGtaoTemporalFilter;
  }
  if (forwardPost.forwardGtaoDownsample !== undefined) {
    view.forwardGtaoDownsample = forwardPost.forwardGtaoDownsample;
  }
  if (forwardPost.forwardGtaoCompute !== undefined) {
    view.forwardGtaoCompute = forwardPost.forwardGtaoCompute;
  }
  const ssaoScale = input.forwardSsaoScale;
  if (
    (forwardPost.forwardFullDepthSsao ||
      (hasScreenShadow && input.forwardScreenShadow?.ambientOcclusion === true)) &&
    ssaoScale !== undefined &&
    ssaoScale > 0 &&
    ssaoScale < 1
  ) {
    view.forwardSsaoScale = ssaoScale;
  }
  if (opaqueHzbTwoPhase) view.opaqueHzbTwoPhase = true;
  if (hasWaterSlw) view.hasWaterSlw = true;
  if (hasUnderwaterPostProcess) view.hasUnderwaterPostProcess = true;
  if (forwardPositionOnlyDepth !== undefined) {
    view.forwardPositionOnlyDepth = forwardPositionOnlyDepth;
  }
  if (renderScale !== undefined) {
    view.renderScale = renderScale;
    view.fixedSceneScale = input.fixedSceneScale;
  }
  if (bloomFormat !== undefined) view.bloomFormat = bloomFormat;
}

function applyWaveBcdTopologyFields(
  view: MutableStandardGraphTopology,
  wave: Partial<KernelStandardGraphTopology>,
): void {
  view.outputDither = wave.outputDither;
  view.outputContract = wave.outputContract;
  view.outputColorSpace = wave.outputColorSpace;
  if (wave.premultipliedAlpha !== undefined) view.premultipliedAlpha = wave.premultipliedAlpha;
  if (wave.hasColorLut !== undefined) view.hasColorLut = wave.hasColorLut;
  view.bloomQuality = wave.bloomQuality;
  view.bloomGaussianTier = wave.bloomGaussianTier;
  if (wave.hasPartialViewport !== undefined) view.hasPartialViewport = wave.hasPartialViewport;
  if (wave.surfaceMipBias !== undefined) view.surfaceMipBias = wave.surfaceMipBias;
  view.forwardScreenRoute = wave.forwardScreenRoute;
  if (wave.cloudDirect !== undefined) view.cloudDirect = wave.cloudDirect;
  if (wave.cloudReflection !== undefined) view.cloudReflection = wave.cloudReflection;
  if (wave.waterPossiblyIntersecting !== undefined) {
    view.waterPossiblyIntersecting = wave.waterPossiblyIntersecting;
  }
  if (wave.hasOpaqueFog !== undefined) view.hasOpaqueFog = wave.hasOpaqueFog;
  if (wave.unfoggedOpaque !== undefined) view.unfoggedOpaque = wave.unfoggedOpaque;
  if (wave.oitEnabled !== undefined) view.oitEnabled = wave.oitEnabled;
}

export function buildStandardTopologyKey(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: StandardTopologyBaseInput,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): {
  readonly topology: KernelStandardGraphTopology;
  readonly topoKey: string;
  readonly featureKey: string;
} {
  const compositeOnly = base.compositeOnly === true || input.compositeOnly === true;
  const { shaftKey, shaftOcclusion } = prepareLightShaftTopology(
    input,
    base,
    features,
    compositeOnly,
  );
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
  const deferredCompact = resolveEffectiveDeferredCompactBudget(
    input,
    base,
    features,
    deferredPath,
  );
  const deferred = resolveDeferredTopology(
    input,
    base,
    features,
    deferredPath,
    supportsCompute,
    deferredCompact.compactGbuffer,
  );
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
    deferredCompact,
  );
  const renderScale = standardSceneScale(input, base);
  const hzbMipCount = forwardPost.forwardInlineSsr
    ? inlineReflectionMipCount(input, renderScale)
    : 0;
  const lens = forwardPost.lensTopo;
  const view: MutableStandardGraphTopology = {
    ...base,
    supportsCompute,
    compositeOnly,
    hasContactShadow: effectiveHasContactShadow,
    hwrtDirectionalShadow,
    directOutputMergedPass,
    planarDepthPrefilter:
      base.directTargetOutput && (input.camera.planarPrefilter?.prefilterRoughness ?? 0) > 0,
    // Forward VSM marks receiver pages before opaque shading, even with automatic depth policy.
    forwardPrepass:
      !deferredPath &&
      input.forwardPrepass !== false &&
      isVirtualShadowMapOptionEnabled(input.virtualShadowMap) &&
      input.lights.some(isDirectionalShadowCaster)
        ? true
        : input.forwardPrepass,
    hasVelocityFeature: featureFlags.hasVelocityFeature,
    hasSkybox: input.skybox !== undefined,
    sampleCount,
    aoEnabled: forwardPost.aoEnabled,
    mrtGBuffer: forwardPost.mrtGBuffer,
    compactGbuffer: forwardPost.compactGbuffer,
    deferredPath,
    deferredAo: deferred.deferredAo,
    deferredSsr: deferred.deferredSsr,
    deferredVisibleSurface: deferred.deferredVisibleSurface,
    deferredVisibleSurfaceTwoPhase: deferred.deferredVisibleSurfaceTwoPhase,
    forwardInlineSsr: forwardPost.forwardInlineSsr,
    forwardFullDepthSsao: forwardPost.forwardFullDepthSsao,
    hzbMipCount,
    forwardScreenShadow: effectiveForwardScreenShadow,
    bloomEnabled: !base.directTargetOutput && input.camera.bloom?.enabled === true,
    bloomPrefilter: (input.camera.bloom?.threshold ?? 1.0) >= 0,
    fxaaEnabled: !base.directTargetOutput && input.camera.fxaa === true,
    surfaceWidth: input.width,
    surfaceHeight: input.height,
    hasReadback: input.readbackTicketId !== undefined,
    hasHdrReadback: input.hdrReadbackTicketId !== undefined,
    hasLdrReadback: input.ldrReadbackTicketId !== undefined,
    snapshotCopyCount: input.snapshotCopies?.length ?? 0,
    hasBarrelDistortion: lens.hasBarrelDistortion,
    hasLensFlare: lens.hasLensFlare,
    lensFlareConsumerKind: lens.lensFlareConsumerKind,
    lensFlarePortable: lens.lensFlarePortable,
    hasMotionBlur: lens.hasMotionBlur,
  };
  applyDeferredTopologyFields(view, deferred);
  applyForwardTopologyFields(
    view,
    input,
    forwardPost,
    effectiveForwardScreenShadow !== undefined,
    opaqueHzbTwoPhase,
    hasWaterSlw,
    featureFlags.hasUnderwaterPostProcess,
    base.forwardPositionOnlyDepth,
    renderScale,
    base.bloomFormat,
  );
  if (input.extraReadbacks !== undefined) {
    view.extraReadbackFormats = input.extraReadbacks.map((r) => r.format);
  }
  applyWaveBcdTopologyFields(
    view,
    resolveWaveBcdTopologyExtras(
      shaftOcclusion,
      input,
      base,
      features,
      compositeOnly,
      deferredPath,
      effectiveForwardScreenShadow,
    ),
  );
  const prepass = resolveStandardPrepassPlan(view, features, featureFlags);
  view.msaaTemporal = prepass.msaaTemporal;
  view.prepassMode = prepass.prepassMode;
  view.needsMsaaDepthResolve = prepass.needsMsaaDepthResolve;
  view.hasLabeledSceneDepth = prepass.hasLabeledSceneDepth;
  view.forwardPrepassDepth = prepass.forwardPrepassDepth;
  const topology: KernelStandardGraphTopology = view;
  const featureKey = encodeFeatureTopologyKey(features, topology);
  return {
    topology,
    featureKey,
    topoKey: formatTopologyKeyString(topology, base, featureKey) + shaftKey,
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
      for (let m = 0; m < 16; m++) f[vpBase + m] = vp[m] as number;
    }
    const rectBase = SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + ss.localSlot * 4;
    f[rectBase] = (ss.atlasSlot % cSafe) * wScale;
    f[rectBase + 1] = Math.floor(ss.atlasSlot / cSafe) * hScale;
    f[rectBase + 2] = wScale;
    f[rectBase + 3] = hScale;
  }
}
export function directionalFilterCode(shadowLight: KernelStandardLightInput | undefined): number {
  const value = shadowLight?.shadowFilter;
  return value !== undefined && Number.isFinite(value)
    ? Math.max(0, Math.min(15, Math.round(value)))
    : 0;
}

function hasNoViewClipping(f: Float32Array, u: Uint32Array): boolean {
  // Both original view planes and the four extended planes.
  if (u[183] !== 0) return false;
  for (let i = 0; i < 3; ++i) {
    if (f[132 + i] !== 0 || f[172 + i] !== 0) return false;
  }
  for (let i = 480; i < 496; ++i) if (f[i] !== 0) return false;
  return true;
}

/** Only specialize an opaque HDR receiver after *all* view writers have run.
 * Compare packed inputs, including explicit overrides and the active screen passes.
 * Frame/sampling sequence numbers in the upper half never affect this decision.
 */
export function isSimpleMobileView(f: Float32Array, u: Uint32Array): boolean {
  const flags = (u[180] ?? 0) & 0xffff;
  if (
    (flags & ~KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE) !==
    (KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG | MOBILE_PCF3)
  )
    return false;
  if ((flags & KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE) !== 0 && (f[445] ?? -1) < 0) return false;
  // Direct output, screen AO, cloud and ray-traced shadows, DynamicGi, env rotation.
  if (
    f[448] !== 0 ||
    f[475] !== 0 ||
    f[367] !== 0 ||
    f[478] !== 0 ||
    u[511] !== 0 ||
    f[372] !== 0 ||
    f[373] !== 0 ||
    f[374] !== 0 ||
    f[375] !== 1
  )
    return false;
  return hasNoViewClipping(f, u);
}

/** Unsupported raw codes keep the existing receiver decision in the module default. */
export function forwardShadowFilter(
  shadowLight: KernelStandardLightInput | undefined,
  scene4Bgl: boolean,
): number {
  if (!scene4Bgl) {
    const code = (shadowLight?.shadowFilter ?? 0) & 0xf;
    // Only select receivers implemented by the uniform backend.
    return code === 1 || code === 4 || code === 5 || code === MOBILE_PCF3 ? code : 6;
  }
  const code = directionalFilterCode(shadowLight);
  return code === 0 ? 6 : code <= MOBILE_PCF3 ? code : 0;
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
  let flags = directionalFilterCode(shadowLight);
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
  if (isStandardCameraOrtho(input.camera)) {
    flags |= KERNEL_VIEW_FLAG_IS_ORTHO;
  }
  flags |= (temporalFrameIndex & 0xffff) << 16;
  return flags >>> 0;
}

export const BACKGROUND_CUBE_UBO_FLOATS = 36;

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
  directFlags = 0,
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
  out[35] = directFlags;
}

export function isStandardCameraOrtho(camera: KernelStandardCameraInput): boolean {
  const { proj, projection, viewProj } = camera;
  if (projection === 'orthographic') return true;
  if (proj !== undefined && proj.length >= 16) {
    return Math.abs((proj[15] ?? 0) - 1) < 1e-4 && Math.abs(proj[11] ?? 0) < 1e-4;
  }
  if (projection === 'perspective') return false;
  // VP-only callers have no projection metadata. Move the former fragment test here.
  const x = viewProj[3] ?? 0;
  const y = viewProj[7] ?? 0;
  const z = viewProj[11] ?? 0;
  return x * x + y * y + z * z < 1e-8;
}

function writeViewMatrixOrIdentity(
  f: Float32Array,
  view: Float32Array | undefined,
  offset: number,
): void {
  if (view !== undefined && view.length >= 16) {
    for (let i = 0; i < 16; i++) f[offset + i] = view[i] as number;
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
    readonly dynamicGiTranslucencyFlags?: number | undefined;
    readonly prevElapsedSeconds?: number | undefined;
    readonly hwrtDirectionalShadowActive?: boolean | undefined;
    readonly volumetricFogMaxDist?: number | undefined;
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
  const viewportPacked =
    ((Math.max(1, input.width | 0) & 0xffff) | ((Math.max(1, input.height | 0) & 0xffff) << 16)) >>>
    0;
  // view_flags: [render flags, packed viewport, bitcast(surfaceMipBias), clip plane metadata] at 180..183.
  const u32 = getCachedBufferU32View(f);
  const renderFlags = encodeStandardViewRenderFlags(
    input,
    shadowLight,
    hasContactShadow,
    isMsaa,
    temporalActive,
    temporalFrameIndex,
    tailExtras?.externalOpaqueFog === true,
    tailExtras?.solarTransmittance === true,
  );
  u32[viewMatOffset + 24] = renderFlags;
  f[viewMatOffset + 23] = (renderFlags & KERNEL_VIEW_FLAG_IS_ORTHO) !== 0 ? 1.0 : 0.0;
  u32[viewMatOffset + 25] = viewportPacked >>> 0;
  writeStandardViewMipBias(f, input, tailExtras?.surfaceMipBias);
  u32[viewMatOffset + 27] = applyExtendedViewClippingPlanes(f, viewMatOffset, input.camera) >>> 0;
  packPointShadowBiasUniform(f, viewMatOffset + 28, input.lights, pointShadows);
  packSpotShadowUniforms(f, spotShadows, activeCascadeVps, atlasCols, atlasRows);
  packStandardViewEnvAndInvVpTail(f, input);
  const solarSunLightIdx = packAtmosphereAerialUniform(
    f,
    VIEW_ATMOSPHERE_OFFSET,
    input.waterUnderwater === true ? undefined : input.atmosphereAerial,
    tailExtras?.solarTransmittance === true ? input.lights : undefined,
  );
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
  packShadowPcssViewUniform(
    f,
    VIEW_SHADOW_PCSS_OFFSET,
    shadowLight,
    tailExtras?.hwrtDirectionalShadowActive === true,
    solarSunLightIdx,
  );
  packStandardViewWaveETail(f, u32, input, tailExtras);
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

function copyFloatsOffset(
  dst: Float32Array,
  dstOff: number,
  src: ArrayLike<number>,
  count: number,
): void {
  for (let i = 0; i < count; i++) dst[dstOff + i] = src[i] as number;
}

function packStandardViewEnvAndInvVpTail(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
): void {
  const envRotOffset = 372;
  if (f.length >= envRotOffset + 4) {
    const er = input.envCubeRotation;
    if (er !== undefined) {
      const ex = er[0] ?? 0;
      const ey = er[1] ?? 0;
      const ez = er[2] ?? 0;
      const ew = er[3] ?? 1;
      const len = Math.sqrt(ex * ex + ey * ey + ez * ez + ew * ew) || 1;
      f[envRotOffset] = ex / len;
      f[envRotOffset + 1] = ey / len;
      f[envRotOffset + 2] = ez / len;
      f[envRotOffset + 3] = ew / len;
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
      copyFloatsOffset(f, envSkyShOffset, sh, 28);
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
  input: Omit<KernelStandardFrameInput, 'objects'>,
  overrideBias: number | undefined,
): void {
  const rawBias = overrideBias ?? input.surfaceMipBias ?? input.camera.surfaceMipBias;
  f[KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET] = materialMipBias(rawBias);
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
    copyFloatsOffset(f, offset, forwardSsrUniform.prevViewProj, 16);
  } else {
    copyFloatsOffset(f, offset, input.camera.viewProj, 16);
  }
  f[offset + 16] = forwardSsrUniform?.active === true ? 1.0 : 0.0;
  f[offset + 17] = forwardSsrUniform?.maxDistance ?? 12.0;
  f[offset + 18] = forwardSsrUniform?.thickness ?? 0.2;
  f[offset + 19] = forwardSsrUniform?.maxRoughness ?? 0.65;
  const camNear =
    input.camera.near !== undefined && input.camera.near > 0 ? input.camera.near : 0.1;
  const rawFar = projectionFar(input.camera);
  const camFar =
    rawFar === undefined
      ? 100
      : !Number.isFinite(rawFar) || rawFar <= 0
        ? 0
        : rawFar > camNear
          ? rawFar
          : 100;
  const camOrtho = isStandardCameraOrtho(input.camera);
  f[offset + 20] = camNear;
  f[offset + 21] = camFar;
  f[offset + 22] = camOrtho ? 1.0 : 0.0;
  f[offset + 23] = forwardSsrUniform?.hasSsaoMask === true ? 1.0 : 0.0;
}

/** Inverse mobile CSM transition from the first packed cascade and one layer's width. */
export function mobileCsmInvTransition(f: Float32Array, first: number, resolution: number): number {
  const sx = Math.max(Math.hypot(f[first] ?? 0, f[first + 4] ?? 0, f[first + 8] ?? 0), 1e-6);
  const sz = Math.hypot(f[first + 2] ?? 0, f[first + 6] ?? 0, f[first + 10] ?? 0);
  const texelWorld = 2 / (sx * Math.max(1, Math.round(resolution)));
  return 1 / Math.max(1e-5, 2.5 * texelWorld * sz);
}

function packShadowPcssViewUniform(
  f: Float32Array,
  offset: number,
  shadowLight: KernelStandardLightInput | undefined,
  hwrtDirectionalShadowActive = false,
  solarSunLightIndex = -1,
): void {
  if (f.length < offset + 4) return;
  const pcssAngRad =
    shadowLight?.sourceAngle !== undefined && Number.isFinite(shadowLight.sourceAngle)
      ? 0.5 * Math.max(0, shadowLight.sourceAngle) * (Math.PI / 180)
      : shadowLight?.shadowAngularRadius !== undefined &&
          Number.isFinite(shadowLight.shadowAngularRadius) &&
          shadowLight.shadowAngularRadius >= 0
        ? shadowLight.shadowAngularRadius
        : 0.5 * 0.5357 * (Math.PI / 180);
  const pcssMaxPenumbra =
    shadowLight?.shadowMaxPenumbraTexels !== undefined &&
    Number.isFinite(shadowLight.shadowMaxPenumbraTexels) &&
    shadowLight.shadowMaxPenumbraTexels > 0
      ? shadowLight.shadowMaxPenumbraTexels
      : 4.0;
  // PCSS and mobile 3x3 are mutually exclusive per view. The latter
  // consumes the inverse transition instead of an angular light radius.
  f[offset] =
    directionalFilterCode(shadowLight) === MOBILE_PCF3
      ? mobileCsmInvTransition(f, 16, 1 / ((f[116] ?? 1) * (f[118] ?? 1)))
      : Math.tan(pcssAngRad);
  f[offset + 1] = pcssMaxPenumbra;
  f[offset + 2] = hwrtDirectionalShadowActive ? 1.0 : 0.0;
  f[offset + 3] = solarSunLightIndex >= 0 ? solarSunLightIndex : -1.0;
}

export function packAtmosphereAerialUniform(
  f: Float32Array,
  offset: number,
  aerial: KernelStandardAtmosphereAerialInput | undefined,
  lights?: readonly KernelStandardLightInput[],
): number {
  if (f.length < offset + 28) return -1;
  if (aerial === undefined || !(aerial.planetRadius > 0) || !(aerial.atmosphereHeight > 0)) {
    f.fill(0, offset, offset + 28);
    return -1;
  }
  f[offset + 0] = aerial.sunDirection[0];
  f[offset + 1] = aerial.sunDirection[1];
  f[offset + 2] = aerial.sunDirection[2];
  f[offset + 3] = Math.max(0, aerial.sunIntensity);
  f[offset + 4] = aerial.sunColor[0];
  f[offset + 5] = aerial.sunColor[1];
  f[offset + 6] = aerial.sunColor[2];
  f[offset + 7] = Math.min(0.95, Math.max(-0.95, aerial.mieAnisotropy));
  f[offset + 8] = Math.max(1, aerial.planetRadius * 0.001);
  f[offset + 9] = Math.max(0.1, aerial.atmosphereHeight * 0.001);
  f[offset + 10] = aerial.aerialPerspectiveDistanceScale;
  f[offset + 11] = Math.max(0, aerial.multipleScattering);
  f[offset + 12] = aerial.rayleighScattering[0] * 1000.0;
  f[offset + 13] = aerial.rayleighScattering[1] * 1000.0;
  f[offset + 14] = aerial.rayleighScattering[2] * 1000.0;
  f[offset + 15] = Math.max(0.001, aerial.rayleighScaleHeight * 0.001);
  f[offset + 16] = aerial.mieScattering * 1000.0;
  f[offset + 17] = aerial.mieAbsorption * 1000.0;
  f[offset + 18] = Math.max(0.001, aerial.mieScaleHeight * 0.001);
  f[offset + 19] = aerial.exposureScale;
  f[offset + 20] = aerial.absorption[0] * 1000.0;
  f[offset + 21] = aerial.absorption[1] * 1000.0;
  f[offset + 22] = aerial.absorption[2] * 1000.0;
  f[offset + 23] = aerial.absorptionPeakHeight * 0.001;
  f[offset + 24] = Math.max(0.001, aerial.absorptionHalfWidth * 0.001);
  // Aerial transport quality belongs to its screen pass. In the view tail,
  // yzw is either linear ground RGB (black is valid) or {-1, 0, 0} for
  // integration at the shaded position. Never overwrite the sun radiance.
  const sun = resolveAtmosphereSunLightIndex(lights, aerial.sunLightIndex);
  if (sun >= 0 && lights?.[sun]?.perPixelAtmosphereTransmittance !== true) {
    const rgb =
      aerial.groundSolarTransmittance ??
      resolveFrameGroundSolarTransmittance(aerial, lights).transmittance;
    f.set(rgb, offset + 25);
  } else {
    f[offset + 25] = -1;
    f[offset + 26] = 0;
    f[offset + 27] = 0;
  }
  return sun;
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

type StandardCullTarget = Pick<RenderKernelExecutionTarget, 'cull'> | KernelCullParams[];

export interface StandardTranslucencyCullScratch {
  readonly planes24: Float32Array;
  readonly accum: MutableTranslucencyCountAccumulator;
  result?: import('./types.js').KernelVisibleTranslucencyCounts | undefined;
}

export function createStandardTranslucencyCullScratch(): StandardTranslucencyCullScratch {
  return {
    planes24: new Float32Array(24),
    accum: {
      standardTransparentCount: 0,
      waterSlwCount: 0,
      trackedStandardTotal: 0,
      trackedWaterSlwTotal: 0,
      standardTransparentConservative: false,
      waterSlwConservative: false,
    },
  };
}

export interface StandardFrameCullTranslucencyContext {
  readonly rootObjects: KernelSceneObjects;
  readonly sceneSources: ReadonlyMap<unknown, KernelSceneSource> | Iterable<KernelSceneSource>;
  readonly externalHasTransparent: boolean;
  readonly hasWaterSlw: boolean;
  readonly customTransparentCount: number;
  readonly fallbackTransparentCount: number;
  readonly scratch: StandardTranslucencyCullScratch;
}

function isSceneSourceMap(
  sceneSources: ReadonlyMap<unknown, KernelSceneSource> | Iterable<KernelSceneSource>,
): sceneSources is ReadonlyMap<unknown, KernelSceneSource> {
  return (
    typeof (sceneSources as ReadonlyMap<unknown, KernelSceneSource>).get === 'function' &&
    typeof (sceneSources as ReadonlyMap<unknown, KernelSceneSource>).values === 'function'
  );
}

function iterateSceneSources(
  sceneSources: ReadonlyMap<unknown, KernelSceneSource> | Iterable<KernelSceneSource>,
): Iterable<KernelSceneSource> {
  return isSceneSourceMap(sceneSources) ? sceneSources.values() : sceneSources;
}

function resetTranslucencyAccumulator(accum: MutableTranslucencyCountAccumulator): void {
  accum.standardTransparentCount = 0;
  accum.waterSlwCount = 0;
  accum.trackedStandardTotal = 0;
  accum.trackedWaterSlwTotal = 0;
  accum.standardTransparentConservative = false;
  accum.waterSlwConservative = false;
}

function buildVisibleTranslucencyCounts(
  standardTransparentCount: number,
  waterSlwCount: number,
  customTransparentCount: number,
  standardTransparentConservative: boolean,
  waterSlwConservative: boolean,
): import('./types.js').KernelVisibleTranslucencyCounts {
  return {
    standardTransparentCount,
    waterSlwCount,
    customTransparentCount,
    ...(standardTransparentConservative ? { standardTransparentConservative: true } : {}),
    ...(waterSlwConservative ? { waterSlwConservative: true } : {}),
  };
}

function scanSceneTranslucencySources(
  cullViewProj: Float32Array | undefined,
  layerMask: number,
  ctx: StandardFrameCullTranslucencyContext,
): { readonly tracked: boolean; readonly untracked: boolean; readonly invalidVp: boolean } {
  const { planes24, accum } = ctx.scratch;
  resetTranslucencyAccumulator(accum);
  let tracked = false;
  let untracked = ctx.externalHasTransparent;
  let planesReady = false;
  const hasValidVp = cullViewProj !== undefined && cullViewProj.length >= 16;
  const ensurePlanes = (): boolean => {
    if (!hasValidVp) return false;
    if (!planesReady) {
      extractFrustumPlanes(cullViewProj, planes24, false);
      planesReady = true;
    }
    return true;
  };
  if (ctx.rootObjects.transparent > 0) {
    tracked = true;
    if (ensurePlanes()) {
      ctx.rootObjects.accumulateVisibleTranslucencyCounts(planes24, layerMask, accum);
    }
  }
  for (const src of iterateSceneSources(ctx.sceneSources)) {
    if (src.hasUntrackedTransparent) untracked = true;
    if (!src.hasTrackedTransparent) continue;
    tracked = true;
    if (ensurePlanes()) {
      src.accumulateVisibleTranslucencyCounts(planes24, layerMask, accum);
    }
  }
  return { tracked, untracked, invalidVp: tracked && !hasValidVp };
}

function resolveViewVisibleTranslucencyCounts(
  supportsScene4Bgl: boolean,
  camera: KernelStandardCameraInput,
  cullViewProj: Float32Array | undefined,
  mainSummary: KernelCullSummary | undefined,
  ctx: StandardFrameCullTranslucencyContext,
): import('./types.js').KernelVisibleTranslucencyCounts {
  const customCount = ctx.customTransparentCount;
  if (!supportsScene4Bgl) {
    return buildVisibleTranslucencyCounts(
      ctx.fallbackTransparentCount,
      0,
      customCount,
      false,
      false,
    );
  }
  const layerMask = (camera.cullMask ?? 0xffff_ffff) >>> 0;
  const scan = scanSceneTranslucencySources(cullViewProj, layerMask, ctx);
  const summaryCount =
    typeof mainSummary?.visibleTransparentCount === 'number'
      ? mainSummary.visibleTransparentCount
      : undefined;
  if (scan.invalidVp) {
    return buildVisibleTranslucencyCounts(0, 0, customCount, true, ctx.hasWaterSlw);
  }
  if (!scan.tracked) {
    const stdCount = summaryCount ?? 0;
    const stdConservative = scan.untracked && summaryCount === undefined;
    return buildVisibleTranslucencyCounts(
      stdCount,
      0,
      customCount,
      stdConservative,
      ctx.hasWaterSlw,
    );
  }
  const { accum } = ctx.scratch;
  // Reconcile against the authoritative Rust cull summary so untracked or externally mutated
  // transparent draws never falsely skip standard transparent composition, while preserving
  // SLW-only separation (`summaryCount - accum.waterSlwCount === 0`).
  const unaccountedSummary =
    summaryCount !== undefined ? Math.max(0, summaryCount - accum.waterSlwCount) : 0;
  const standardCount = Math.max(accum.standardTransparentCount, unaccountedSummary);
  const stdConservative =
    accum.standardTransparentConservative ||
    (scan.untracked && (summaryCount === undefined || summaryCount > 0));
  const slwConservative =
    accum.waterSlwConservative || (ctx.hasWaterSlw && accum.trackedWaterSlwTotal === 0);
  return buildVisibleTranslucencyCounts(
    standardCount,
    accum.waterSlwCount,
    customCount,
    stdConservative,
    slwConservative,
  );
}

// A new recorder starts at cull ID 1. An immediate backend supplies its own IDs.
// Both transports consume the same ordered sequence, including planar captures.
function issueStandardCull(target: StandardCullTarget, request: KernelCullParams) {
  if (Array.isArray(target)) return target.push(request) as CullId;
  const result = target.cull(request);
  return result.ok ? result.value.cullId : result;
}

function cullingViewProjection(camera: KernelStandardCameraInput): Float32Array {
  const { near, far, viewProj } = camera;
  if (
    near === undefined ||
    far === undefined ||
    !Number.isFinite(far) ||
    !(far > near) ||
    projectionFar(camera) !== Infinity
  )
    return viewProj;
  // Keep the raster matrix (including jitter) intact. Remap only its clip Z row
  // from infinite reverse Z to the finite range used for visibility tests.
  const cull = viewProj.slice();
  for (let i = 2; i < 16; i += 4) {
    cull[i] = ((viewProj[i] ?? 0) * far - (viewProj[i + 1] ?? 0) * near) / (far - near);
  }
  return cull;
}

function issueStandardCullWithSummary(
  target: StandardCullTarget,
  request: KernelCullParams,
): Result<
  { readonly cullId: CullId; readonly summary?: KernelCullSummary | undefined },
  KernelError
> {
  if (Array.isArray(target)) return ok({ cullId: target.push(request) as CullId });
  const result = target.cull(request);
  return result.ok ? ok({ cullId: result.value.cullId, summary: result.value }) : result;
}

const EMPTY_CULL_IDS: readonly CullId[] = Object.freeze([]);

export function runStandardFrameCulls(
  target: StandardCullTarget,
  supportsScene4Bgl: boolean,
  renderShadowPass: boolean,
  cascadeCount: number,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly (readonly [number, number, number])[],
  cascadeLayerMasks: Uint32Array,
  camera: KernelStandardCameraInput,
  planarCaptures?: readonly KernelStandardPlanarCaptureInput[],
  translucency?: StandardFrameCullTranslucencyContext,
): Result<
  {
    readonly mainCullId: CullId;
    readonly shadowCullIds: readonly CullId[];
    readonly planarCullIds: readonly CullId[];
  },
  KernelError
> {
  if (!supportsScene4Bgl) {
    if (translucency !== undefined) {
      translucency.scratch.result = resolveViewVisibleTranslucencyCounts(
        false,
        camera,
        undefined,
        undefined,
        translucency,
      );
    }
    return ok({
      mainCullId: 1 as CullId,
      shadowCullIds: EMPTY_CULL_IDS,
      planarCullIds: EMPTY_CULL_IDS,
    });
  }
  let shadowCullIds: CullId[] | readonly CullId[] = EMPTY_CULL_IDS;
  if (renderShadowPass && cascadeCount > 0) {
    const arr: CullId[] = [];
    for (let c = 0; c < cascadeCount; c++) {
      const sc = issueStandardCull(target, {
        viewProj: cascadeVps[c] as Float32Array,
        cameraPos: cascadeCamPositions[c] as readonly [number, number, number],
        layerMask: cascadeLayerMasks[c] ?? 0xffff_ffff,
        flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
      });
      if (typeof sc !== 'number') return sc;
      arr.push(sc);
    }
    shadowCullIds = arr;
  }
  let planarCullIds: CullId[] | readonly CullId[] = EMPTY_CULL_IDS;
  if (planarCaptures !== undefined && planarCaptures.length > 0) {
    const arr: CullId[] = [];
    for (let i = 0; i < planarCaptures.length; i++) {
      const cap = planarCaptures[i] as KernelStandardPlanarCaptureInput;
      const pc = issueStandardCull(target, {
        viewProj: cullingViewProjection(cap.camera),
        cameraPos: cap.camera.position,
        layerMask: cap.camera.cullMask ?? 0xffff_ffff,
        flags: 0,
      });
      if (typeof pc !== 'number') return pc;
      arr.push(pc);
    }
    planarCullIds = arr;
  }
  const mainCullVp = cullingViewProjection(camera);
  const mcRes = issueStandardCullWithSummary(target, {
    viewProj: mainCullVp,
    cameraPos: camera.position,
    layerMask: camera.cullMask ?? 0xffff_ffff,
    flags: 0,
  });
  if (!mcRes.ok) return mcRes;
  if (translucency !== undefined) {
    translucency.scratch.result = resolveViewVisibleTranslucencyCounts(
      true,
      camera,
      mainCullVp,
      mcRes.value.summary,
      translucency,
    );
  }
  return ok({ mainCullId: mcRes.value.cullId, shadowCullIds, planarCullIds });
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

// Consume the already-rounded material values. The opaque standard parent
// owns transmission0.rgb and uniform coat parents own distance reference RGB.
// Keep raw IOR and specular fields intact for GBuffer and custom readers.
export function packDielectricF0(out: Float32Array, offset: number): void {
  const ior = out[27] ?? 1.5;
  const reflectance = dielectricReflectance(ior);
  const intensity = Math.min(out[34] ?? 1, 2);
  for (let c = 0; c < 3; c++) {
    out[offset + c] = Math.min(Math.fround(reflectance * (out[36 + c] ?? 1)), 1) * intensity;
  }
}

export function packMaterialParams(input: KernelStandardMaterialInput, out: Float32Array): void {
  const transparent = usesTransparentOutput(input);
  const extraFlags = packMaterialExtraFlags(input);
  writeKernelMaterialUniform(
    out,
    input,
    transparent,
    input.normalTextureKey !== undefined && input.hasBumpMap !== true,
    extraFlags,
  );
  writeMaterialUvTransform(out, input.uvTransform);
  out[22] = input.flipYSlotMask ?? 0;
  out[23] = packShadingModelMetaWord(input);
  if (
    out.length >= 76 &&
    (input.customShaderKey === undefined
      ? !transparent && canUseStandardOpaquePbr(input)
      : input.customStandardPbrOnly === true)
  ) {
    packDielectricF0(out, 68);
    out[71] = Math.min(out[34] ?? 1, 1);
  }
  if (out.length >= 80) packMaterialSubsurfaceUniform(input, out);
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
    input.camera.localExposure !== undefined ||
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
    for (let m = 0; m < 16; m++) vpOut[m] = explicitVp[m] as number;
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
    publication: Pick<KernelScenePublication, 'begin' | 'accept' | 'reject'>,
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
    const committed = commitScenePublication(publication, kernel, writer);
    return committed.ok ? ok(undefined) : committed;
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

function resolveStandardViewMipBias(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  tailExtras?: { readonly surfaceMipBias?: number | undefined },
): number {
  const mipBias =
    tailExtras?.surfaceMipBias ?? input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0;
  return materialMipBias(mipBias);
}

function cameraTransmissionBackdropBit(camera: KernelStandardCameraInput): number {
  return camera.hasTransmission === true && camera.skipTransparent !== true
    ? KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT
    : 0;
}

function packStandardViewEnvTint(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
): void {
  const eqTint = input.envCubeSource === 'specified-equirect' ? input.envCubeTint : undefined;
  const base = VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET;
  if (eqTint === undefined) {
    f[base + 1] = 0.0;
    f[base + 2] = 0.0;
    f[base + 3] = 0.0;
    return;
  }
  f[base + 1] = eqTint[0] - 1.0;
  f[base + 2] = eqTint[1] - 1.0;
  f[base + 3] = eqTint[2] - 1.0;
}

export function resolveDirectionalHalfAngleRad(
  light:
    | {
        readonly sourceAngle?: number | undefined;
        readonly shadowAngularRadius?: number | undefined;
      }
    | undefined,
): number {
  if (light?.sourceAngle !== undefined && Number.isFinite(light.sourceAngle)) {
    return 0.5 * Math.max(0, light.sourceAngle) * (Math.PI / 180);
  }
  if (
    light?.shadowAngularRadius !== undefined &&
    Number.isFinite(light.shadowAngularRadius) &&
    light.shadowAngularRadius >= 0
  ) {
    return light.shadowAngularRadius;
  }
  return 0.5 * 0.5357 * (Math.PI / 180);
}

function packStandardViewWaveETail(
  f: Float32Array,
  u32: Uint32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  tailExtras?: {
    readonly surfaceMipBias?: number | undefined;
    readonly dynamicGiTranslucencyFlags?: number | undefined;
    readonly prevElapsedSeconds?: number | undefined;
    readonly hwrtDirectionalShadowActive?: boolean | undefined;
    readonly volumetricFogMaxDist?: number | undefined;
  },
): void {
  // VIEW_UNIFORM_BYTES = 2048 (VIEW_UNIFORM_FLOATS = 512, including translated_world_origin)
  if (f.length < 512) return;
  packStandardViewExtraClipPlanes(f, input.camera.clippingPlanes);
  f[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET] = resolveStandardViewMipBias(input, tailExtras);
  packStandardViewEnvTint(f, input);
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
  if (rawPvt !== undefined) {
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET] = rawPvt[0];
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 1] = rawPvt[1];
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 2] = rawPvt[2];
  } else {
    const camPos = input.camera.position;
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET] = -camPos[0];
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 1] = -camPos[1];
    f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 2] = -camPos[2];
  }
  const primarySunIdx = resolveAtmosphereSunLightIndex(input.lights);
  const primarySun = primarySunIdx >= 0 ? input.lights?.[primarySunIdx] : undefined;
  const primaryHalfAngle = resolveDirectionalHalfAngleRad(primarySun);
  f[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 3] =
    input.camera.sunSourceRadius ?? Math.sin(primaryHalfAngle);
  const volMaxDist =
    input.waterUnderwater !== true &&
    tailExtras?.volumetricFogMaxDist !== undefined &&
    Number.isFinite(tailExtras.volumetricFogMaxDist) &&
    tailExtras.volumetricFogMaxDist > 0
      ? tailExtras.volumetricFogMaxDist
      : 0;
  f[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET] = volMaxDist;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 1] = input.compactGbuffer === true ? 1 : 0;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 2] = rawPvt !== undefined ? 1 : 0;
  u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 3] =
    ((tailExtras?.dynamicGiTranslucencyFlags ?? 0) |
      (volMaxDist > 0 ? 16 : 0) |
      cameraTransmissionBackdropBit(input.camera)) >>>
    0;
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
    for (let i = 0; i < 16; i++) dst[i] = prevVpSrc[i] as number;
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
      sm === 'clear-coat' ||
      (mat.input.clearcoat ?? 0) > 0 ||
      mat.input.clearcoatEnabled === true ||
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
    if (lacksForwardScreenShadow(mat.input)) return true;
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
    cameraTransmissionBackdropBit(input.camera) === 0 &&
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
  fixedSceneScale = false,
): [number, number] {
  const s =
    renderScale !== undefined && renderScale < 0.999
      ? normalizeSceneScale(renderScale, fixedSceneScale)
      : 1;
  const extent = resolveRenderScaledExtent(width, height, s, fixedSceneScale);
  return [extent.width, extent.height];
}
