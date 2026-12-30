import {
  FORWARD_NO_EXTRA_DIRECTIONALS,
  FORWARD_NO_LOCALS,
  FORWARD_PRIMARY_ONLY,
  forwardPassVariant,
  UNIFORM_GATHER_CSM,
  UNIFORM_NO_CLIP,
  uniformUsesScreenMasks,
} from '../kernel/forward-pass-variant.js';
import { forwardDfgFlags } from './forward-dfg-lut.js';
import { hasPassShaderDescriptor, resolveShaderForPass } from './pass-shader-resolution.js';
import {
  dielectricReflectance,
  environmentScale,
  materialIor,
  resolveDefaultSheen,
  unitWeight,
} from './shared-shaders.js';
import {
  canBatchFallbackDraws,
  isFallbackDrawInstancingEligible,
  usesOpaqueInstancePage,
} from './standard-fallback-batches.js';
import { bindFallbackMaterialSlots } from './standard-fallback-bindings.js';
import {
  bindFallbackCustomSurfaceResources,
  resolveEffectiveCustomSurfaceVariantFlags,
} from './standard-fallback-custom-surface.js';
import {
  standardForwardTextureMask,
  usesDefaultUniformOpaqueInputs,
} from './standard-material-features.js';
import { fallbackVertexLayoutId } from './uniform-vertex-layout.js';

// Internal pass-builder helpers for Standard 3D PBR RenderPipeline.
// Holds shadow/sky/depth/forward/opaque/transparent/transmission/bloom/tonemap/FXAA/overlay
// pass builders and draw encoders shared with standard-graph.ts.

export { addForwardScreenShadowProjectionPass } from './forward-screen-shadow.js';

import {
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod/cluster-lod-draw-encode.js';
import { hasOnlyPrimaryDirectional } from './forward-light-rows.js';
import type {
  KernelGraphColorAttachment,
  KernelGraphFrameResources,
  KernelGraphLoadOp,
  KernelGraphRasterEncoder,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import {
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_OCCLUSION_CANDIDATES,
  DRAW_FLAG_OCCLUSION_INDIRECT,
  DRAW_FLAG_SEEDED_DEPTH,
  DRAW_PASS_VARIANT_SHIFT,
  SORT_BACK_TO_FRONT,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId, TextureId } from './kernel-primitives.js';
import {
  type KernelError,
  ok,
  PASS_TAG_DEPTH_PREPASS,
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_LESS,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  type Result,
} from './kernel-primitives.js';
import type { LensFlareConsumerKind } from './lens-post.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
} from './shaders.js';
import {
  clearFallbackSkinSliceCache,
  createFallbackSkinSliceCache,
  encodeFallbackDepthDraws,
  FALLBACK_DEPTH_UBO_FLOATS,
  FALLBACK_INSTANCE_PAGE_SIZE,
  type FallbackDepthPageScratch,
  type PreparedFallbackDepthBatch,
  packFallbackMaterialFlags,
  packFallbackUvTransform,
  prepareFallbackDepthDraws,
  resolveFallbackSkinUniformSlice,
  type UniformSliceRef,
} from './standard-fallback-depth-passes.js';
import { depthFormatHasStencil } from './standard-graph-present-passes.js';

export {
  encodeFallbackDepthDraws,
  FALLBACK_DEPTH_UBO_FLOATS,
  type PreparedFallbackDepthBatch,
  prepareFallbackDepthDraws,
} from './standard-fallback-depth-passes.js';
export {
  addDebugAndUiOverlayPasses,
  addDepthResolvePass,
  addPlanarDepthPrefilterPass,
  addPresentBlitPass,
  depthFormatHasStencil,
} from './standard-graph-present-passes.js';

import type {
  KernelResourceKey,
  KernelStandardCustomDraw,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
  UniformPbrVariantKind,
} from './types.js';

export type KernelStandardPrepassMode =
  | 'none'
  | 'single-sample'
  | 'msaa-native'
  | 'msaa-center-only';

export interface KernelStandardGraphTopology {
  readonly hdrFormat: GPUTextureFormat;
  readonly outputFormat: GPUTextureFormat;
  readonly headless: boolean;
  readonly compositeOnly?: boolean | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly forwardPrepass?: import('./types.js').ForwardPrepassPolicy | undefined;
  readonly prepassMode?: KernelStandardPrepassMode | undefined;
  readonly msaaTemporal?: boolean | undefined;
  readonly needsMsaaDepthResolve?: boolean | undefined;
  readonly hasVelocityFeature?: boolean | undefined;
  /** Optional `EVelocityOutputPass` timing override (`depth-pass` / `base-pass` / `after-base-pass`). */
  readonly velocityOutputPass?:
    | import('./features/velocity-pass-policy.js').VelocityOutputPass
    | undefined;
  /** True when a pre-BasePass compute AO pass requires full Early-Z depth before BasePass. */
  readonly computeAoBeforeBasePass?: boolean | undefined;
  /** True when selective BasePass outputs require full Early-Z depth (`IsUsingSelectiveBasePassOutputs`). */
  readonly selectiveBasePassOutputs?: boolean | undefined;
  /** True when DBuffer decals read depth before BasePass (`UseDBuffer`). */
  readonly dbufferDecals?: boolean | undefined;
  /** True when virtual texturing requires a full Early-Z depth prepass. */
  readonly virtualTexturing?: boolean | undefined;
  /** True when stencil LOD dither requires a full Early-Z depth prepass. */
  readonly stencilLodDither?: boolean | undefined;
  readonly hasExternalOutputTarget?: boolean | undefined;
  readonly directTargetOutput?: boolean | undefined;
  readonly directOutputMergedPass?: boolean | undefined;
  readonly directNeedsPresentBlit?: boolean | undefined;
  /** When true, runs PrefilterPlanarReflectionPS (depth-aware vertical Gaussian prefilter) into the planar output target. */
  readonly planarDepthPrefilter?: boolean | undefined;
  readonly outputColorFormats?: readonly GPUTextureFormat[] | undefined;
  readonly hasExternalDepthTarget?: boolean | undefined;
  readonly hasBackgroundTexture?: boolean | undefined;
  readonly hasStencil?: boolean | undefined;
  readonly supportsDepth32FloatStencil8?: boolean | undefined;
  readonly hasTransmission?: boolean | undefined;
  readonly hasContactShadow?: boolean | undefined;
  readonly hwrtDirectionalShadow?: boolean | undefined;
  readonly hasOpaqueDepthSnapshot?: boolean | undefined;
  readonly hasOpaqueColorSnapshot?: boolean | undefined;
  readonly hasLabeledSceneDepth?: boolean | undefined;
  readonly hasSingleLayerMedium?: boolean | undefined;
  /** When true, camera is underwater: transparents run before `before-medium` (Water SLW) so submerged transparents enter the water refraction backdrop. */
  readonly waterUnderwater?: boolean | undefined;
  readonly waterPossiblyIntersecting?: boolean | undefined;
  /** Orthographic or stateless capture. The cloud pass targets scene color directly. */
  readonly cloudDirect?: boolean | undefined;
  /** Captures use the ordinary AP path even when the main view requests a second integration. */
  readonly cloudReflection?: boolean | undefined;
  readonly supportsScene4Bgl: boolean;
  readonly hasShadowLight: boolean;
  readonly hasStaticShadowLayer?: boolean | undefined;
  readonly shadowAtlasDim: number;
  readonly shadowAtlasHeight?: number | undefined;
  readonly primaryShadowTileDim?: number | undefined;
  readonly hasSkybox: boolean;
  readonly hasTransparent: boolean;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly aoEnabled?: boolean | undefined;
  readonly mrtGBuffer?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly compactGbufferChannels?: boolean | undefined;
  readonly clusterLodSplitCut?: boolean | undefined;
  readonly clusterLodProfileMain?: boolean | undefined;
  readonly clusterLodTwoPass?: boolean | undefined;
  readonly clusterLod?: boolean | undefined;
  readonly clusterLodDebug?: boolean | undefined;
  readonly geometryRoutingDebug?: boolean | undefined;
  readonly visibilityBuffer?: boolean | undefined;
  readonly visibilityDebugReadbacks?: boolean | undefined;
  readonly virtualShadowMap?: boolean | undefined;
  readonly virtualShadowMapDebug?: boolean | undefined;
  readonly deferredPath?: boolean | undefined;
  readonly deferredAo?: boolean | undefined;
  readonly deferredAoLevels?: 1 | 2 | 3 | undefined;
  readonly deferredGtao?: boolean | undefined;
  readonly deferredGtaoSpatialFilter?: boolean | undefined;
  readonly deferredGtaoTemporalFilter?: boolean | undefined;
  readonly deferredGtaoDownsample?: boolean | undefined;
  readonly deferredGtaoUseNormals?: boolean | undefined;
  readonly deferredGtaoCompute?: boolean | undefined;
  readonly deferredSsr?: boolean | undefined;
  readonly forwardPrepassDepth?: boolean | undefined;
  readonly forwardInlineSsr?: boolean | undefined;
  /** SSAO evaluation scale relative to the internal scene. Visibility is resolved at scene size. */
  readonly forwardSsaoScale?: number | undefined;
  readonly forwardFullDepthSsao?: boolean | undefined;
  readonly forwardAoLevels?: 1 | 2 | 3 | undefined;
  readonly forwardGtao?: boolean | undefined;
  readonly forwardGtaoSpatialFilter?: boolean | undefined;
  readonly forwardGtaoTemporalFilter?: boolean | undefined;
  readonly forwardGtaoDownsample?: boolean | undefined;
  readonly forwardGtaoCompute?: boolean | undefined;
  readonly hzbMipCount?: number | undefined;
  readonly deferredSubsurface?: boolean | undefined;
  readonly hasForwardOnlyDeferred?: boolean | undefined;
  readonly deferredForwardOnlyOcclusion?: boolean | undefined;
  readonly hasDeferredSceneData?: boolean | undefined;
  readonly deferredVisibleSurface?: boolean | undefined;
  readonly deferredVisibleSurfaceTwoPhase?: boolean | undefined;
  /** When true, runs two-phase Reverse-Z HZB GPU occlusion culling on standard opaque / G-Buffer passes. */
  readonly opaqueHzbTwoPhase?: boolean | undefined;
  readonly forwardScreenShadow?:
    | {
        readonly format: 'r8unorm' | 'rgba8unorm';
        readonly neutral: boolean;
        /** A directional-only mask can reuse the ordinary scene lighting and material bindings. */
        readonly sceneReceiver?: boolean;
      }
    | undefined;
  readonly hasWaterSlw?: boolean | undefined;
  readonly hasUnderwaterPostProcess?: boolean | undefined;
  readonly forwardPositionOnlyDepth?: boolean | undefined;
  readonly renderScale?: number | undefined;
  readonly fixedSceneScale?: boolean | undefined;
  readonly bloomEnabled: boolean;
  readonly bloomPrefilter?: boolean | undefined;
  readonly bloomFormat?: GPUTextureFormat | undefined;
  readonly fxaaEnabled: boolean;
  readonly hasBarrelDistortion?: boolean | undefined;
  readonly hasLensFlare?: boolean | undefined;
  readonly lensFlareConsumerKind?: LensFlareConsumerKind | undefined;
  readonly lensFlarePortable?: boolean | undefined;
  readonly localExposure?: 'grid' | 'fast' | 'full' | undefined;
  readonly hasMotionBlur?: boolean | undefined;
  readonly surfaceWidth?: number | undefined;
  readonly surfaceHeight?: number | undefined;
  readonly hasDebugLines: boolean;
  readonly hasUiOverlay: boolean;
  readonly nativeUi?: 'compositor' | 'texture' | undefined;
  readonly hasReadback: boolean;
  readonly hasHdrReadback?: boolean | undefined;
  readonly hasLdrReadback?: boolean | undefined;
  readonly snapshotCopyCount?: number | undefined;
  readonly extraReadbackFormats?: readonly GPUTextureFormat[] | undefined;
  readonly outputDither?: boolean | undefined;
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly hasColorLut?: boolean | undefined;
  readonly bloomQuality?: 3 | 4 | 5 | undefined;
  readonly bloomGaussianTier?: 0 | 1 | 2 | 3 | undefined;
  readonly forwardScreenRoute?: 'none' | 'route-a' | 'route-b' | undefined;
  readonly unfoggedOpaque?: boolean | undefined;
  readonly hasOpaqueFog?: boolean | undefined;
  readonly oitEnabled?: boolean | undefined;
  readonly hasPartialViewport?: boolean | undefined;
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
  readonly surfaceMipBias?: number | undefined;
  readonly hasPlanarReflectionInline?: boolean | undefined;
}

export interface StandardGBufferTargets {
  readonly normal: KernelGraphTextureHandle;
  readonly diffuse: KernelGraphTextureHandle;
  readonly metalRough: KernelGraphTextureHandle;
  readonly roughness: KernelGraphTextureHandle;
  readonly depth: KernelGraphTextureHandle;
}

export interface DeferredGBufferTargets {
  readonly normalPacked: KernelGraphTextureHandle;
  readonly specular: KernelGraphTextureHandle;
  readonly albedo: KernelGraphTextureHandle;
  readonly context: KernelGraphTextureHandle | undefined;
  readonly receiver: KernelGraphTextureHandle | undefined;
  readonly visibleSurface: KernelGraphTextureHandle | undefined;
  readonly temporal: KernelGraphTextureHandle | undefined;
  readonly screenAo: KernelGraphTextureHandle | undefined;
  readonly reflectionFallback: KernelGraphTextureHandle | undefined;
  readonly specularResponse: KernelGraphTextureHandle | undefined;
  readonly subsurfaceDiffuse: KernelGraphTextureHandle | undefined;
}

export interface StandardGraphTargets {
  readonly hdrColor: KernelGraphTextureHandle;
  readonly msaaColor: KernelGraphTextureHandle | undefined;
  readonly sceneColorTargets: readonly KernelGraphTextureHandle[];
  readonly resolveColorTargets: readonly KernelGraphTextureHandle[] | undefined;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly externalDepth: KernelGraphTextureHandle | undefined;
  readonly shadowDepth: KernelGraphTextureHandle | undefined;
  readonly staticShadowDepth: KernelGraphTextureHandle | undefined;
  readonly primaryShadowDepth: KernelGraphTextureHandle | undefined;
  readonly primaryShadowDummy: KernelGraphTextureHandle | undefined;
  readonly csmShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly spotShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
  readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
  readonly contactMask: KernelGraphTextureHandle | undefined;
  readonly prepassCenterDepth: KernelGraphTextureHandle | undefined;
  readonly msaaTemporal: KernelGraphTextureHandle | undefined;
  readonly resolvedScreenDepth: KernelGraphTextureHandle | undefined;
  readonly resolvedScreenTemporal: KernelGraphTextureHandle | undefined;
  readonly forwardHzb: KernelGraphTextureHandle | undefined;
  readonly forwardSsaoMask: KernelGraphTextureHandle | undefined;
  readonly ssrHistoryRead: KernelGraphTextureHandle | undefined;
  readonly ssrHistoryWrite: KernelGraphTextureHandle | undefined;
  readonly forwardShadowMask: KernelGraphTextureHandle | undefined;
  readonly forwardScreenSurface?: KernelGraphTextureHandle | undefined;
  readonly hzbPlan?: import('./depth-pyramid.js').KernelDepthPyramidPlan | undefined;
  readonly oitTargets?: import('./features/oit-composite-feature.js').OitGraphTargets | undefined;
  readonly ldrColor: KernelGraphTextureHandle | undefined;
  readonly gbuffer: StandardGBufferTargets | undefined;
  readonly deferredGbuffer: DeferredGBufferTargets | undefined;
  readonly outputTarget: KernelGraphTextureHandle;
  readonly directUsesTransientSceneColor: boolean;
  readonly targets: MutableKernelPipelineTargets;
}

export function applyPassViewportScissor(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
): void {
  const vp = frame.camera.viewport;
  if (vp !== undefined) pass.setViewport(vp[0], vp[1], vp[2], vp[3], 0, 1);
  const sc = frame.camera.scissor;
  if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
}

function prepareCustomDraws(
  draws: readonly KernelStandardCustomDraw[],
  res: KernelGraphFrameResources,
  outBindings: BindingSetId[],
): void {
  outBindings.length = 0;
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as KernelStandardCustomDraw;
    const b = res.beginBindingSet();
    if (draw.uniformBytes !== undefined && draw.uniformBytes.byteLength > 0) {
      const slice = res.writeUniform(draw.uniformBytes);
      b.bindUniformSlice(draw.uniformSlot ?? 0, slice.offset, slice.length);
    }
    const textures = draw.textures;
    if (textures !== undefined) {
      for (let t = 0; t < textures.length; t++) {
        const tex = textures[t] as NonNullable<KernelStandardCustomDraw['textures']>[number];
        if (tex.cubeView === true) {
          b.bindTextureView(tex.slot, tex.textureId, { dimension: 'cube' });
        } else if (tex.depthAspect === true) {
          b.bindTextureView(tex.slot, tex.textureId, { aspect: 'depth-only' });
        } else {
          b.bindTexture(tex.slot, tex.textureId);
        }
        if (tex.samplerSlot !== undefined && tex.samplerId !== undefined) {
          b.bindSampler(tex.samplerSlot, tex.samplerId);
        }
      }
    }
    outBindings.push(b.finish());
  }
}

const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

function encodeCustomDraws(
  pass: KernelGraphRasterEncoder,
  draws: readonly KernelStandardCustomDraw[],
  bindings: readonly BindingSetId[],
  negativeOnly: boolean,
): void {
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as KernelStandardCustomDraw;
    const isNeg = (draw.renderOrder ?? 0) < 0;
    if (isNeg !== negativeOnly) continue;
    pass.setShaderPipeline(draw.shader, draw.renderStateBits ?? 0, 2, draw.vertexLayoutId ?? 1);
    const bg = bindings[i];
    if (bg !== undefined) pass.setBindGroup(0, bg);
    pass.setVertexBuffer(0, draw.meshId);
    if (draw.instanceBufferId !== undefined) {
      pass.setVertexBuffer((1 | VB_SLOT_BUFFER_FLAG) >>> 0, draw.instanceBufferId);
    }
    const instances = Math.max(1, draw.instanceCount ?? 1);
    const firstInstance = draw.firstInstance ?? 0;
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, instances, draw.firstIndex, draw.baseVertex, firstInstance);
    } else {
      pass.draw(draw.vertexCount, instances, draw.firstVertex, firstInstance);
    }
  }
}

const FALLBACK_UBO_FLOATS = 64; // 256 bytes = 1 mat4 + 12 vec4

function packUniformDrawPhysicalTail(out: Float32Array, draw: KernelUniformFallbackDraw): void {
  const sc = draw.sheenColor;
  out[44] = draw.clearcoat ?? 0.0;
  out[45] = draw.clearcoatRoughness ?? 0.0;
  out[46] = draw.sheenRoughness ?? 1.0;
  out[47] = materialIor(draw.ior);
  out[48] = sc?.[0] ?? 0.0;
  out[49] = sc?.[1] ?? 0.0;
  out[50] = sc?.[2] ?? 0.0;
  out[51] = resolveDefaultSheen(draw);
  packUniformDrawAnisoIridescenceClip(out, draw);
}

function packUniformDrawAnisoIridescenceClip(
  out: Float32Array,
  draw: KernelUniformFallbackDraw,
): void {
  out[52] = draw.anisotropy ?? 0.0;
  out[53] = draw.anisotropyRotation ?? 0.0;
  out[54] = unitWeight(draw.iridescence ?? 0.0);
  out[55] = draw.bumpScale ?? 0.0;
  out[56] = Math.max(1, draw.iridescenceIor ?? 1.3);
  out[57] = draw.iridescenceThicknessMin ?? 100.0;
  out[58] = draw.iridescenceThicknessMax ?? 400.0;
  const mcp = uniformMaterialPlane(draw);
  out[60] = mcp?.[0] ?? 0.0;
  out[61] = mcp?.[1] ?? 0.0;
  out[62] = mcp?.[2] ?? 0.0;
  out[63] = mcp?.[3] ?? 0.0;
}

function packUniformDrawScratch(
  out: Float32Array,
  draw: KernelUniformFallbackDraw,
  skinSlot: number,
  outU32?: Uint32Array,
): void {
  out.set(draw.worldMatrix, 0);
  const tint = draw.tint;
  out[16] = draw.baseColor[0] * (tint !== undefined ? tint[0] : 1);
  out[17] = draw.baseColor[1] * (tint !== undefined ? tint[1] : 1);
  out[18] = draw.baseColor[2] * (tint !== undefined ? tint[2] : 1);
  out[19] = draw.baseColor[3] * (tint !== undefined ? tint[3] : 1);
  out[20] = draw.emissive[0];
  out[21] = draw.emissive[1];
  out[22] = draw.emissive[2];
  out[23] = unitWeight(draw.occlusionStrength ?? 1);
  out[24] = draw.roughness;
  out[25] = draw.metallic;
  out[26] = draw.alphaCutoff ?? 0.5;
  out[27] = packFallbackMaterialFlags(draw);
  out[28] = draw.normalScale ?? 1.0;
  out[29] = draw.normalScaleY ?? draw.normalScale ?? 1.0;
  out[30] = environmentScale(draw.envMapIntensity);
  out[31] = draw.receiveShadow === false ? 0.0 : 1.0;
  packFallbackUvTransform(out, draw);
  out[38] = skinSlot;
  out[39] = draw.skinInLocalSpace === true ? 1 : 0;
  const specInt =
    draw.specularIntensity !== undefined && Number.isFinite(draw.specularIntensity)
      ? Math.max(0, Math.min(4, draw.specularIntensity))
      : 1.0;
  const specMilli = Math.round(specInt * 1000);
  if (outU32 !== undefined) {
    outU32[40] = draw.lightingChannels === undefined ? 0xffff_ffff : draw.lightingChannels >>> 0;
    outU32[41] = specMilli;
    outU32[42] = 0;
    outU32[43] = 0;
  } else {
    const u32 = new Uint32Array(out.buffer, out.byteOffset + 40 * 4, 4);
    u32[0] = draw.lightingChannels === undefined ? 0xffff_ffff : draw.lightingChannels >>> 0;
    u32[1] = specMilli;
    u32[2] = 0;
    u32[3] = 0;
  }
  packUniformDrawPhysicalTail(out, draw);
  const weight = Math.fround(specMilli * Math.fround(0.001));
  out[59] = dielectricReflectance(out[47] ?? 1.5) * weight;
}

function fallbackDrawDepthCompareBits(draw: KernelUniformFallbackDraw): number {
  if (draw.depthTest === false) return RENDER_STATE_DEPTH_ALWAYS;
  switch (draw.depthCompare) {
    case 'less':
      return RENDER_STATE_DEPTH_LESS;
    case 'less-equal':
      return RENDER_STATE_DEPTH_LESS_EQUAL;
    case 'greater':
      return RENDER_STATE_DEPTH_GREATER;
    case 'greater-equal':
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
    case 'equal':
      return RENDER_STATE_DEPTH_EQUAL;
    case 'always':
      return RENDER_STATE_DEPTH_ALWAYS;
    default:
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
  }
}

function fallbackDrawBlendBits(draw: KernelUniformFallbackDraw): number {
  if (draw.blendMode === 'multiply') return RENDER_STATE_MULTIPLICATIVE_BLEND;
  if (draw.additive === true || draw.blendMode === 'additive') {
    return RENDER_STATE_ADDITIVE_BLEND;
  }
  if (
    draw.blendMode === 'premultiplied' ||
    (draw.transparent && draw.premultipliedAlpha === true)
  ) {
    return RENDER_STATE_PREMULTIPLIED_BLEND;
  }
  if (draw.transparent || draw.blendMode === 'alpha') {
    return RENDER_STATE_ALPHA_BLEND;
  }
  return 0;
}

function fallbackDrawRenderStateBits(draw: KernelUniformFallbackDraw): number {
  const depthWrite = (draw.depthWrite !== undefined ? draw.depthWrite : !draw.transparent)
    ? RENDER_STATE_DEPTH_WRITE
    : 0;
  const cull =
    draw.cullMode === 'none' || draw.doubleSided === true
      ? RENDER_STATE_CULL_NONE
      : draw.cullMode === 'front'
        ? RENDER_STATE_CULL_FRONT
        : RENDER_STATE_CULL_BACK;
  return depthWrite | fallbackDrawDepthCompareBits(draw) | cull | fallbackDrawBlendBits(draw);
}

import {
  resolveFallbackPbrVariantKind,
  resolveUniformPbrFeatureFlags,
} from './standard-fallback-uniforms.js';

export { resolveUniformPbrFeatureFlags };

function uniformMaterialPlane(draw: KernelUniformFallbackDraw) {
  return draw.clippingPlane ?? draw.clippingPlanes?.[0];
}

function selectLegacyFallbackShader(
  frame: KernelStandardPipelineFrame,
  kind: UniformPbrVariantKind,
): ShaderProgramId {
  switch (kind) {
    case 'line-list':
      return frame.shaders.uniformPbrLineList;
    case 'line-strip':
      return frame.shaders.uniformPbrLineStrip;
    case 'points':
      return frame.shaders.uniformPbrPoints;
    case 'forward-screen':
      return frame.shaders.uniformPbrForwardScreen ?? frame.shaders.uniformPbrOpaque;
    case 'forward-screen-skinned':
      return frame.shaders.uniformPbrForwardScreenSkinned ?? frame.shaders.uniformPbrOpaqueSkinned;
    case 'opaque-single-matrix':
    case 'opaque-skinned':
      return frame.shaders.uniformPbrOpaqueSkinned;
    default:
      return frame.shaders.uniformPbrOpaque;
  }
}

function selectFallbackShader(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  variantFlags: number,
): ShaderProgramId {
  if (
    draw.customSurface !== undefined ||
    (draw.depthBiasShaderId !== undefined && draw.depthBiasShaderId !== 0)
  ) {
    return frame.getFallbackBiasedShader !== undefined
      ? frame.getFallbackBiasedShader(
          draw,
          variantFlags,
          frame.forwardScreenRoute === 'route-b',
          frame.forwardShadowFilter,
        )
      : (draw.depthBiasShaderId ?? (0 as ShaderProgramId));
  }
  const kind = resolveFallbackPbrVariantKind(
    draw,
    frame.forwardScreenRoute === 'route-b',
    frame.independentSkinDepth === true,
  );
  if (frame.getUniformPbrShader !== undefined) {
    return frame.getUniformPbrShader(
      kind,
      variantFlags,
      standardForwardTextureMask(draw),
      frame.forwardShadowFilter,
      draw.uniformStandardOnly,
      draw.flatShading,
      usesDefaultUniformOpaqueInputs(draw),
      draw,
    );
  }
  return selectLegacyFallbackShader(frame, kind);
}

const SKINNED_OPAQUE_QUEUE_MIN = 2451;
const SKINNED_OPAQUE_QUEUE_MAX = 2490;

/** Dedicated unfogged opaque (`Material.fog === false`) sub-bands within `[0..2500]`. */
export const UNFOGGED_RIGID_OPAQUE_QUEUE = 2342;
export const UNFOGGED_RIGID_CUSTOM_QUEUE = 2343;
export const UNFOGGED_RIGID_MASKED_QUEUE = 2344;
export const UNFOGGED_SKINNED_OPAQUE_QUEUE = 2466;
export const UNFOGGED_SKINNED_CUSTOM_QUEUE = 2467;
export const UNFOGGED_SKINNED_MASKED_QUEUE = 2468;

/** Non-overlapping 4-BGL Weighted Blended OIT & sorted transparent queue anchors. */
export const WATER_SLW_TRANSPARENT_QUEUE = 2550;
export const OIT_RIGID_STRAIGHT_QUEUE = 3000;
export const OIT_RIGID_PREMUL_QUEUE = 3250;
export const OIT_SKINNED_STRAIGHT_QUEUE = 3500;
export const OIT_SKINNED_PREMUL_QUEUE = 3750;
export const OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE = 4000;
export const TRANSMISSION_BACK_TRANSPARENT_QUEUE = 4010;
export const TRANSMISSION_FRONT_TRANSPARENT_QUEUE = 4011;
export const SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE = 4012;

/**
 * Emits contiguous `[subMin, subMax]` slices of `[qMin, qMax]` excluding SingleLayerWater (`2550`)
 * and SingleLayerMedium (`4003`). Aligns with /
 * `PlanarReflectionRendering.cpp`: planar reflection captures skip water/medium surfaces because
 * those surfaces consume the reflection target being captured rather than casting into themselves.
 */
function forEachQueueRangeExcludingWater(
  qMin: number,
  qMax: number,
  emit: (subMin: number, subMax: number) => void,
): void {
  let cur = qMin;
  if (cur <= WATER_SLW_TRANSPARENT_QUEUE && qMax >= WATER_SLW_TRANSPARENT_QUEUE) {
    if (cur < WATER_SLW_TRANSPARENT_QUEUE) emit(cur, WATER_SLW_TRANSPARENT_QUEUE - 1);
    cur = WATER_SLW_TRANSPARENT_QUEUE + 1;
  }
  if (
    cur <= SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE &&
    qMax >= SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE
  ) {
    if (cur < SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE) {
      emit(cur, SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE - 1);
    }
    cur = SINGLE_LAYER_MEDIUM_TRANSPARENT_QUEUE + 1;
  }
  if (cur <= qMax) emit(cur, qMax);
}

export type OpaqueFogSplitFilter = 'all' | 'fogged-only' | 'unfogged-only';

function isSkinnedOpaqueQueue(queue: number): boolean {
  return queue >= SKINNED_OPAQUE_QUEUE_MIN && queue <= SKINNED_OPAQUE_QUEUE_MAX;
}

/**
 * Emits contiguous `[qMin, qMax]` sub-ranges of `[rangeMin, rangeMax]` excluding any queue
 * present in `customQueues` for which `shouldExclude(entry)` returns true (zero allocations).
 */
export function forEachUnexcludedQueueRange(
  rangeMin: number,
  rangeMax: number,
  customQueues: readonly { readonly queue: number }[],
  shouldExclude: (entry: { readonly queue: number }) => boolean,
  emit: (qMin: number, qMax: number) => void,
): void {
  if (rangeMin > rangeMax) return;
  let cur = rangeMin;
  while (cur <= rangeMax) {
    let nextExcl = rangeMax + 1;
    for (let i = 0; i < customQueues.length; i++) {
      const entry = customQueues[i];
      if (entry === undefined) continue;
      if (entry.queue >= cur && entry.queue <= rangeMax && shouldExclude(entry)) {
        if (entry.queue < nextExcl) nextExcl = entry.queue;
      }
    }
    if (nextExcl > cur) {
      emit(cur, nextExcl - 1);
    }
    cur = nextExcl + 1;
  }
}

export function addSkyboxPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
  options?: {
    readonly resolveTarget?: KernelGraphTextureHandle | undefined;
    readonly mainDepth?: KernelGraphTextureHandle | undefined;
    readonly depthLoadOp?: GPULoadOp | undefined;
    readonly compositeOnly?: boolean | undefined;
  },
): Result<void, KernelError> {
  const resolveTarget = options?.resolveTarget;
  const mainDepth = options?.mainDepth;
  const depthLoadOp = options?.depthLoadOp ?? 'clear';
  const depthHasStencil = mainDepth !== undefined && depthFormatHasStencil(mainDepth.format);
  let skyBg = 0;
  return builder.addRasterPass('standard-skybox', {
    ...(options?.compositeOnly === true ? { when: () => false } : {}),
    colorAttachments: [
      {
        target: hdrColor,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        ...(directOutput
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'clear',
        storeOp: resolveTarget !== undefined ? 'auto' : 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    ...(mainDepth !== undefined
      ? {
          depthAttachment: {
            target: mainDepth,
            loadOp: depthLoadOp,
            storeOp: 'store' as const,
            clearDepth: 0.0,
            ...(depthHasStencil
              ? {
                  stencilLoadOp: depthLoadOp,
                  stencilStoreOp: 'store' as const,
                  clearStencil: 0,
                }
              : {}),
          },
        }
      : {}),
    prepare(frame, res) {
      const slice = res.writeUniform(frame.skyboxUboBytes);
      skyBg = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
    },
    encode(pass, frame) {
      const shader =
        mainDepth !== undefined &&
        frame.shaders.skyboxDepth !== undefined &&
        frame.shaders.skyboxDepth !== 0
          ? frame.shaders.skyboxDepth
          : frame.shaders.skybox;
      pass.drawFullscreen(shader, skyBg as BindingSetId);
    },
  });
}

export function addBackgroundTexturePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
  options?: {
    readonly resolveTarget?: KernelGraphTextureHandle | undefined;
    readonly mainDepth?: KernelGraphTextureHandle | undefined;
    readonly depthLoadOp?: GPULoadOp | undefined;
    readonly compositeOnly?: boolean | undefined;
  },
): Result<void, KernelError> {
  const resolveTarget = options?.resolveTarget;
  const mainDepth = options?.mainDepth;
  const depthLoadOp = options?.depthLoadOp ?? 'clear';
  const depthHasStencil = mainDepth !== undefined && depthFormatHasStencil(mainDepth.format);
  let bgSet = 0;
  let useCube = false;
  return builder.addRasterPass('standard-bg-texture', {
    ...(options?.compositeOnly === true ? { when: () => false } : {}),
    colorAttachments: [
      {
        target: hdrColor,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        ...(directOutput
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'clear',
        storeOp: resolveTarget !== undefined ? 'auto' : 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    ...(mainDepth !== undefined
      ? {
          depthAttachment: {
            target: mainDepth,
            loadOp: depthLoadOp,
            storeOp: 'store' as const,
            clearDepth: 0.0,
            ...(depthHasStencil
              ? {
                  stencilLoadOp: depthLoadOp,
                  stencilStoreOp: 'store' as const,
                  clearStencil: 0,
                }
              : {}),
          },
        }
      : {}),
    prepare(frame, res) {
      if (frame.backgroundCubeTextureId !== undefined) {
        useCube = true;
        const u = res.writeUniform(frame.backgroundCubeUboBytes);
        bgSet = res
          .beginBindingSet()
          .bindTextureView(0, frame.backgroundCubeTextureId, { dimension: 'cube' })
          .bindSampler(1, frame.postSampler)
          .bindUniformSlice(2, u.offset, u.length)
          .finish();
        return;
      }
      useCube = false;
      if (frame.backgroundTextureId === undefined) {
        bgSet = 0;
        return;
      }
      const u = res.writeUniform(frame.backgroundUboBytes);
      bgSet = res
        .beginBindingSet()
        .bindTexture(0, frame.backgroundTextureId)
        .bindSampler(1, frame.postSampler)
        .bindUniformSlice(2, u.offset, u.length)
        .finish();
    },
    encode(pass, frame) {
      if (bgSet === 0) return;
      applyPassViewportScissor(pass, frame);
      const cubeShader =
        mainDepth !== undefined &&
        frame.shaders.envBackgroundCubeDepth !== undefined &&
        frame.shaders.envBackgroundCubeDepth !== 0
          ? frame.shaders.envBackgroundCubeDepth
          : frame.shaders.envBackgroundCube;
      const bg2dShader =
        mainDepth !== undefined &&
        frame.shaders.envBackgroundDepth !== undefined &&
        frame.shaders.envBackgroundDepth !== 0
          ? frame.shaders.envBackgroundDepth
          : frame.shaders.envBackground;
      pass.drawFullscreen(useCube ? cubeShader : bg2dShader, bgSet as BindingSetId);
    },
  });
}

const FALLBACK_DISABLED_PLANAR_BYTES = new Uint8Array(112);

function bindFallbackWaveDResources(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  builder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  spotShadowDepth: KernelGraphTextureHandle | undefined,
  variantFlags: number,
): void {
  const whiteTex = frame.defaultWhiteTexture;
  if (spotShadowDepth !== undefined) {
    res.bindTexture(builder, 22, spotShadowDepth);
  } else {
    builder.bindTexture(
      22,
      frame.spotShadowTextureId ?? frame.defaultSpotShadowTextureId ?? frame.defaultShadowTexture,
    );
  }
  if ((variantFlags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0) {
    builder.bindTexture(24, frame.ltcLambertTextureId ?? whiteTex);
    builder.bindTexture(25, frame.ltcGgxTextureId ?? whiteTex);
  }
  if ((variantFlags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0) {
    const planarTex =
      frame.planarReflectionTextureId !== undefined && frame.planarReflectionTextureId !== 0
        ? frame.planarReflectionTextureId
        : (frame.defaultPlanarReflectionTextureId ?? whiteTex);
    builder.bindTexture(26, planarTex);
    const planarBuf =
      frame.planarReflectionUniformBufferId !== undefined &&
      frame.planarReflectionUniformBufferId !== 0
        ? frame.planarReflectionUniformBufferId
        : frame.defaultPlanarReflectionUniformBufferId;
    if (planarBuf !== undefined && planarBuf !== 0 && typeof builder.bindBuffer === 'function') {
      builder.bindBuffer(27, planarBuf, 0);
    } else {
      const pSlice = res.writeUniform(FALLBACK_DISABLED_PLANAR_BYTES);
      builder.bindUniformSlice(27, pSlice.offset, pSlice.length);
    }
  }
}

function bindFallbackOptionalSsrAndAo(
  res: KernelGraphFrameResources,
  builder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  whiteTex: TextureId,
  variantFlags: number,
  forwardHzb: KernelGraphTextureHandle | undefined,
  forwardSsaoMask: KernelGraphTextureHandle | undefined,
  ssrHistoryRead: KernelGraphTextureHandle | undefined,
): void {
  const hasSsr = (variantFlags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0;
  if (hasSsr) {
    if (forwardHzb !== undefined) res.bindTexture(builder, 14, forwardHzb);
    else builder.bindTexture(14, whiteTex);
  }
  if (uniformUsesScreenMasks(variantFlags)) {
    if (forwardSsaoMask !== undefined) res.bindTexture(builder, 15, forwardSsaoMask);
    else builder.bindTexture(15, whiteTex);
  }
  if (hasSsr) {
    if (ssrHistoryRead !== undefined) res.bindTexture(builder, 28, ssrHistoryRead);
    else builder.bindTexture(28, whiteTex);
  }
}

const CUBE_VIEW_OPTS: { readonly dimension: 'cube' } = Object.freeze({ dimension: 'cube' });

function bindFallbackDrawResources(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  draw: KernelUniformFallbackDraw,
  u: UniformSliceRef,
  sceneSlice: UniformSliceRef,
  shadowDepth: KernelGraphTextureHandle | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
  variantFlags: number,
  skinUniformSlice?: UniformSliceRef | undefined,
  instancePageSlice?: UniformSliceRef | undefined,
  forwardHzb?: KernelGraphTextureHandle | undefined,
  forwardSsaoMask?: KernelGraphTextureHandle | undefined,
  ssrHistoryRead?: KernelGraphTextureHandle | undefined,
  spotShadowDepth?: KernelGraphTextureHandle | undefined,
  oit = false,
): BindingSetId {
  const whiteTex = frame.defaultWhiteTexture;
  const builder = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
  bindFallbackMaterialSlots(builder, frame, draw, sceneSlice, variantFlags, oit);
  if (shadowDepth !== undefined) res.bindTexture(builder, 8, shadowDepth);
  else builder.bindTexture(8, frame.csmShadowTextureId ?? frame.defaultShadowTexture);
  builder.bindSampler(
    9,
    (variantFlags & UNIFORM_GATHER_CSM) !== 0
      ? (frame.uniformShadowGatherSampler ?? frame.defaultShadowSampler)
      : frame.defaultShadowSampler,
  );
  if (uniformUsesScreenMasks(variantFlags)) {
    if (contactMask !== undefined) res.bindTexture(builder, 10, contactMask);
    else builder.bindTexture(10, whiteTex);
  }
  if (skinUniformSlice !== undefined) {
    builder.bindUniformSlice(11, skinUniformSlice.offset, skinUniformSlice.length);
  } else if (instancePageSlice !== undefined) {
    builder.bindUniformSlice(11, instancePageSlice.offset, instancePageSlice.length);
  }
  builder.bindTextureView(
    12,
    frame.envCubeTextureId ?? frame.defaultEnvCubeTexture,
    CUBE_VIEW_OPTS,
  );
  if (frame.fallbackClusterTexId !== undefined) {
    builder.bindDynamicTexture(13, frame.fallbackClusterTexId);
  }
  const effFlags = resolveEffectiveCustomSurfaceVariantFlags(draw.customSurface, variantFlags);
  bindFallbackOptionalSsrAndAo(
    res,
    builder,
    whiteTex,
    effFlags,
    forwardHzb,
    forwardSsaoMask,
    ssrHistoryRead,
  );
  bindFallbackWaveDResources(frame, res, builder, spotShadowDepth, effFlags);
  bindFallbackCustomSurfaceResources(frame, res, builder, draw);
  return builder.finish();
}

/** Prepares WebGL2 fallback draw bindings for the `standard-oit-accumulate` pass. */
export function prepareFallbackOitDrawList(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  draws: readonly KernelUniformFallbackDraw[],
  shadowDepth?: KernelGraphTextureHandle,
  spotShadowDepth?: KernelGraphTextureHandle,
  contactMask?: KernelGraphTextureHandle,
  _forwardHzb?: KernelGraphTextureHandle,
  forwardSsaoMask?: KernelGraphTextureHandle,
  _ssrHistoryRead?: KernelGraphTextureHandle,
): readonly {
  readonly draw: KernelUniformFallbackDraw;
  readonly binding: BindingSetId;
  readonly variantFlags: number;
}[] {
  if (draws.length === 0) return [];
  const variantFlags = resolveUniformPbrFeatureFlags(frame, true);
  const scratch = new Float32Array(FALLBACK_UBO_FLOATS);
  const scratchU32 = new Uint32Array(scratch.buffer);
  const bytes = new Uint8Array(scratch.buffer);
  const skinCache = createFallbackSkinSliceCache();
  const sceneSlice = res.writeUniform(frame.fallbackSceneUboBytes);
  const out: {
    readonly draw: KernelUniformFallbackDraw;
    readonly binding: BindingSetId;
    readonly variantFlags: number;
  }[] = [];
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as KernelUniformFallbackDraw;
    packUniformDrawScratch(scratch, draw, 0, scratchU32);
    const u = res.writeUniform(bytes);
    const skinSlice = resolveFallbackSkinUniformSlice(res, draw, skinCache);
    const binding = bindFallbackDrawResources(
      frame,
      res,
      draw,
      u,
      sceneSlice,
      shadowDepth,
      contactMask,
      variantFlags,
      skinSlice,
      undefined,
      undefined,
      forwardSsaoMask,
      undefined,
      spotShadowDepth,
      true,
    );
    out.push({ draw, binding, variantFlags });
  }
  return out;
}

interface PreparedFallbackBatch {
  draw: KernelUniformFallbackDraw;
  binding: BindingSetId;
  instanceCount: number;
  instanced: boolean;
  variantFlags: number;
  shader: ShaderProgramId;
}

type TransmissionSceneStage = 'pre' | 'back' | 'front';

function emitTransmissionNonBucketQueues(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  layerMask: number,
  extraBindings: BindingSetId | 0,
  overrideField: { readonly overrideShader?: ShaderProgramId },
  transmissionStage: TransmissionSceneStage,
  oitOnly: boolean,
): void {
  const emitRange = (queueMin: number, queueMax: number) => {
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_TRANSPARENT,
      sortMode: SORT_BACK_TO_FRONT,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin,
      queueMax,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      ...overrideField,
      passAttachmentId: 2,
    });
  };
  const ecsOitBandsSafe = !oitOnly && 3000 + (frame.camera.transparentQueueCount ?? 0) <= 3200;
  if (transmissionStage === 'pre') {
    if (ecsOitBandsSafe) emitRange(3200, 3899);
    emitRange(OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE, TRANSMISSION_BACK_TRANSPARENT_QUEUE - 1);
    return;
  }
  if (transmissionStage === 'back') {
    emitRange(TRANSMISSION_BACK_TRANSPARENT_QUEUE, TRANSMISSION_BACK_TRANSPARENT_QUEUE);
    return;
  }
  const preEnd = frame.camera.transmissionPreEnd ?? 0;
  const backEnd = frame.camera.transmissionBackEnd ?? 0;
  const preRan = preEnd > 0;
  const backRan = backEnd > preEnd;
  if (!preRan && ecsOitBandsSafe) emitRange(3200, 3899);
  if (frame.customShadowQueues.length > 0) emitRange(3900, 3999);
  const tailMin = !preRan
    ? OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE
    : !backRan
      ? TRANSMISSION_BACK_TRANSPARENT_QUEUE
      : TRANSMISSION_FRONT_TRANSPARENT_QUEUE;
  if (frame.camera.fogStartsAtMirror === true) {
    forEachQueueRangeExcludingWater(tailMin, 5000, emitRange);
  } else {
    emitRange(tailMin, 5000);
  }
}

function encodeCustomTransparentBucketDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  layerMask: number,
  extraBindings: BindingSetId | 0,
  overrideField: { readonly overrideShader?: ShaderProgramId },
  explicitRange: readonly [number, number] | undefined,
  explicitQueueRange: readonly [number, number] | undefined,
  transmissionStage?: TransmissionSceneStage,
): boolean {
  const oitOnly = explicitQueueRange?.[0] === OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE;
  if (transmissionStage !== undefined && (explicitRange !== undefined || oitOnly)) {
    if (!oitOnly && explicitRange !== undefined && explicitRange[1] > explicitRange[0]) {
      const DRAW_FLAG_SORT_BY_QUEUE = 1 << 3;
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_TRANSPARENT,
        sortMode: SORT_BACK_TO_FRONT,
        drawFlags: DRAW_FLAG_SORT_BY_QUEUE | DRAW_FLAG_INSTANCING,
        queueMin: 3000 + explicitRange[0],
        queueMax: 3000 + explicitRange[1] - 1,
        layerMask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        extraBindings,
        ...overrideField,
        passAttachmentId: 2,
      });
    }
    emitTransmissionNonBucketQueues(
      pass,
      frame,
      layerMask,
      extraBindings,
      overrideField,
      transmissionStage,
      oitOnly,
    );
    return true;
  }
  const customBuckets =
    explicitRange !== undefined
      ? explicitRange[1]
      : explicitQueueRange === undefined &&
          transparent &&
          frame.camera.transparentQueueCount !== undefined &&
          frame.camera.transparentQueueCount > 1
        ? frame.camera.transparentQueueCount
        : 0;
  const startBucket = explicitRange !== undefined ? explicitRange[0] : 0;
  if (customBuckets > startBucket) {
    // Matches `kernel-core/src/draw_list.rs::DRAW_FLAG_SORT_BY_QUEUE` (1 << 3):
    // sort primarily by ascending queue bucket, then back-to-front within each bucket,
    // without changing unified `[2501, 5000]` back-to-front sorting across queues.
    const DRAW_FLAG_SORT_BY_QUEUE = 1 << 3;
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_TRANSPARENT,
      sortMode: SORT_BACK_TO_FRONT,
      drawFlags: DRAW_FLAG_SORT_BY_QUEUE | DRAW_FLAG_INSTANCING,
      queueMin: 3000 + startBucket,
      queueMax: 3000 + customBuckets - 1,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      ...overrideField,
      passAttachmentId: 2,
    });
    if (explicitRange === undefined && frame.customShadowQueues.length > 0) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_TRANSPARENT,
        sortMode: SORT_BACK_TO_FRONT,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 3990,
        queueMax: 3999,
        layerMask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        extraBindings,
        ...overrideField,
        passAttachmentId: 2,
      });
    }
    return true;
  }
  return explicitRange !== undefined;
}

function resolveEzpmmOpaqueShader(
  frame: KernelStandardPipelineFrame,
  seeded: boolean,
  overrideShader: ShaderProgramId | undefined,
  qMin: number,
  qMax: number,
): ShaderProgramId | undefined {
  const shader = frame.shaders.pbrOpaque;
  if (
    seeded &&
    frame.seededMaskedPrepass === true &&
    overrideShader === undefined &&
    frame.hasAlphaToCoverage !== true &&
    frame.camera.clipCaps !== true &&
    shader !== undefined &&
    shader !== 0 &&
    qMin <= 2450 &&
    qMax >= 2450
  ) {
    return shader;
  }
  return undefined;
}

function encodeEzpmmSeededOpaqueDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  qMin: number,
  qMax: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  pbrOpaqueShader: ShaderProgramId,
): void {
  // EZPMM non-discard BasePass override: when a 4-BGL masked depth prepass already executed
  // alpha-mask/clipping discard and seeded `mainDepth`, render standard masked opaque queues
  // (2450 rigid, 2490 skinned; plus 2344/2468 when unfogged opaques are present) with the
  // non-discard PBR shader + `depthCompare: 'equal'` (promoted via `DRAW_FLAG_SEEDED_DEPTH`).
  const emitRange = (minQ: number, maxQ: number, overrideShader?: ShaderProgramId) =>
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      overrideShader,
    );
  const hasUnfogged = frame.unfoggedOpaque === true;
  if (qMin <= 2346 && qMax >= 2346) {
    if (hasUnfogged && qMin <= UNFOGGED_RIGID_MASKED_QUEUE) {
      emitRange(qMin, UNFOGGED_RIGID_MASKED_QUEUE - 1);
      emitRange(UNFOGGED_RIGID_MASKED_QUEUE, UNFOGGED_RIGID_MASKED_QUEUE, pbrOpaqueShader);
      emitRange(UNFOGGED_RIGID_MASKED_QUEUE + 1, 2345);
    } else {
      emitRange(qMin, 2345);
    }
    emitRange(2346, 2346, pbrOpaqueShader);
    emitRange(2347, 2449);
  } else {
    emitRange(qMin, 2449);
  }
  emitRange(2450, 2450, pbrOpaqueShader);
  const skinnedNoDiscard =
    qMax >= 2490 && frame.skinnedObjectCount > 0 ? frame.shaders.skinnedPbrOpaque : undefined;
  if (skinnedNoDiscard !== undefined && skinnedNoDiscard !== 0) {
    if (hasUnfogged) {
      emitRange(2451, UNFOGGED_SKINNED_MASKED_QUEUE - 1);
      emitRange(UNFOGGED_SKINNED_MASKED_QUEUE, UNFOGGED_SKINNED_MASKED_QUEUE, skinnedNoDiscard);
      emitRange(UNFOGGED_SKINNED_MASKED_QUEUE + 1, 2489);
    } else {
      emitRange(2451, 2489);
    }
    emitRange(2490, 2490, skinnedNoDiscard);
    emitRange(2491, qMax);
  } else {
    emitRange(2451, qMax);
  }
}

interface ResolvedOpaque4BglShaders {
  readonly mode: 'none' | 'override' | 'route-a' | 'route-b';
  readonly rigidOpaque: ShaderProgramId | undefined;
  readonly rigidMasked: ShaderProgramId | undefined;
  readonly rigidCustom: ShaderProgramId | undefined;
  readonly skinnedOpaque: ShaderProgramId | undefined;
  readonly skinnedMasked: ShaderProgramId | undefined;
  readonly skinnedCustom: ShaderProgramId | undefined;
}

function normalizeOptionalOverride(id: ShaderProgramId | undefined): ShaderProgramId | undefined {
  return id !== undefined && id !== 0 ? id : undefined;
}

function hasOpaqueDiscardRisk(frame: KernelStandardPipelineFrame): boolean {
  return (
    frame.hasAlphaToCoverage === true ||
    frame.camera.clipCaps === true ||
    frame.camera.clippingPlane !== undefined ||
    frame.camera.clippingPlane1 !== undefined ||
    frame.hasMaterialClipping === true ||
    frame.camera.hasLodTransition === true
  );
}

function resolveRouteBOpaqueShaders(
  frame: KernelStandardPipelineFrame,
  seeded: boolean,
  ezpmmOk: boolean,
): ResolvedOpaque4BglShaders {
  const useNoDiscardOpaque = ezpmmOk || (seeded && !hasOpaqueDiscardRisk(frame));
  const rigidBase = frame.shaders.pbrForwardScreen as ShaderProgramId;
  const rigidNoDiscard =
    useNoDiscardOpaque || ezpmmOk
      ? (normalizeOptionalOverride(frame.shaders.pbrForwardScreenOpaque) ?? rigidBase)
      : rigidBase;
  const hasSkinned = frame.skinnedObjectCount > 0;
  const skinnedBase = hasSkinned
    ? normalizeOptionalOverride(frame.shaders.pbrForwardScreenSkinned)
    : undefined;
  const skinnedNoDiscard =
    hasSkinned && (useNoDiscardOpaque || ezpmmOk)
      ? (normalizeOptionalOverride(frame.shaders.pbrForwardScreenOpaqueSkinned) ?? skinnedBase)
      : skinnedBase;
  return {
    mode: 'route-b',
    rigidOpaque: useNoDiscardOpaque ? rigidNoDiscard : rigidBase,
    rigidMasked: ezpmmOk ? rigidNoDiscard : rigidBase,
    rigidCustom: undefined,
    skinnedOpaque: useNoDiscardOpaque ? skinnedNoDiscard : skinnedBase,
    skinnedMasked: ezpmmOk ? skinnedNoDiscard : skinnedBase,
    skinnedCustom: undefined,
  };
}

function resolveOpaque4BglShaders(
  frame: KernelStandardPipelineFrame,
  seeded: boolean,
): ResolvedOpaque4BglShaders {
  if (frame.overrideShaderId !== 0) {
    const id = frame.overrideShaderId;
    return {
      mode: 'override',
      rigidOpaque: id,
      rigidMasked: id,
      rigidCustom: id,
      skinnedOpaque: id,
      skinnedMasked: id,
      skinnedCustom: id,
    };
  }
  const ezpmmOk =
    seeded &&
    frame.seededMaskedPrepass === true &&
    frame.hasAlphaToCoverage !== true &&
    frame.camera.clipCaps !== true;
  if (
    frame.forwardScreenRoute === 'route-b' &&
    frame.shaders.pbrForwardScreen !== undefined &&
    frame.shaders.pbrForwardScreen !== 0
  ) {
    return resolveRouteBOpaqueShaders(frame, seeded, ezpmmOk);
  }
  const hasSkinned = frame.skinnedObjectCount > 0;
  if (frame.forwardScreenRoute === 'route-a' && frame.shaders.pbrForwardSunShadow !== 0) {
    const rigid = frame.shaders.pbrForwardSunShadow;
    const skinned = hasSkinned
      ? normalizeOptionalOverride(frame.shaders.pbrForwardSunShadowSkinned)
      : undefined;
    return {
      mode: 'route-a',
      rigidOpaque: rigid,
      rigidMasked: rigid,
      rigidCustom: undefined,
      skinnedOpaque: skinned,
      skinnedMasked: skinned,
      skinnedCustom: undefined,
    };
  }
  return {
    mode: 'none',
    rigidOpaque: undefined,
    rigidMasked: ezpmmOk ? normalizeOptionalOverride(frame.shaders.pbrOpaque) : undefined,
    rigidCustom: undefined,
    skinnedOpaque: undefined,
    skinnedMasked:
      ezpmmOk && hasSkinned ? normalizeOptionalOverride(frame.shaders.skinnedPbrOpaque) : undefined,
    skinnedCustom: undefined,
  };
}

// A projected sun uses indirect rows by default on both its dedicated and
// ordinary material receivers. Explicit direct draws and occlusion still own
// their routing, including split queue ranges.
function useIndirectOpaqueRows(frame: KernelStandardPipelineFrame): boolean {
  if (frame.occlusionCandidates) return false;
  return (
    frame.geometryLane === 'automatic' ||
    (frame.geometryLane !== 'direct' && frame.forwardScreenShadow?.sceneReceiver === true)
  );
}

function tryEmitDirectRowIndirectOpaqueRange(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  minQ: number,
  maxQ: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  overrideShader: ShaderProgramId | undefined,
): boolean {
  if (maxQ > 2450 || !useIndirectOpaqueRows(frame)) {
    return false;
  }
  return (
    frame.encodeDirectRowIndirectDraws?.(pass, {
      queueMin: minQ,
      queueMax: maxQ,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      ...(overrideShader === undefined || overrideShader === 0 ? {} : { overrideShader }),
      passAttachmentId: 2,
      viewProj: frame.camera.viewProj,
      seededDepth: (baseDrawFlags & DRAW_FLAG_SEEDED_DEPTH) !== 0,
      recordMainPassDraws: true,
    }) === true
  );
}

function hasCustomDepthPrepass(
  entry: KernelStandardPipelineFrame['customShadowQueues'][number],
): boolean {
  return hasPassShaderDescriptor(entry.depthPrepassShaderKey, entry.depthPrepassShaderId);
}

function isUnprepassedMaskedCustomQueue(entry: { readonly queue: number }): boolean {
  const full = entry as KernelStandardPipelineFrame['customShadowQueues'][number];
  return full.masked === true && !hasCustomDepthPrepass(full);
}

function hasUnprepassedMaskedInRange(
  frame: KernelStandardPipelineFrame,
  minQ: number,
  maxQ: number,
): boolean {
  const queues = frame.customShadowQueues;
  for (let i = 0; i < queues.length; i++) {
    const e = queues[i];
    if (
      e !== undefined &&
      e.masked === true &&
      !hasCustomDepthPrepass(e) &&
      e.queue >= minQ &&
      e.queue <= maxQ
    ) {
      return true;
    }
  }
  return false;
}

function emitOpaqueRangeWithOverrideDirect(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  minQ: number,
  maxQ: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  overrideShader: ShaderProgramId | undefined,
): void {
  if (minQ > maxQ) return;
  if (
    tryEmitDirectRowIndirectOpaqueRange(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      overrideShader,
    )
  ) {
    return;
  }
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_FORWARD_OPAQUE,
    sortMode: SORT_FRONT_TO_BACK,
    drawFlags: baseDrawFlags,
    queueMin: minQ,
    queueMax: maxQ,
    layerMask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    extraBindings,
    ...(overrideShader === undefined || overrideShader === 0 ? {} : { overrideShader }),
    passAttachmentId: 2,
  });
}

function appendUniqueCustomQueues(
  dst: { readonly queue: number }[],
  seen: Set<number>,
  list: readonly { readonly queue: number }[] | undefined,
): void {
  if (list === undefined) return;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e !== undefined && !seen.has(e.queue)) {
      seen.add(e.queue);
      dst.push(e);
    }
  }
}

function emitOpaqueRangeWithOverride(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  minQ: number,
  maxQ: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  overrideShader: ShaderProgramId | undefined,
): void {
  if (minQ > maxQ) return;
  if (
    (baseDrawFlags & DRAW_FLAG_SEEDED_DEPTH) !== 0 &&
    hasUnprepassedMaskedInRange(frame, minQ, maxQ)
  ) {
    forEachUnexcludedQueueRange(
      minQ,
      maxQ,
      frame.customShadowQueues,
      isUnprepassedMaskedCustomQueue,
      (qMin, qMax) => {
        emitOpaqueRangeWithOverrideDirect(
          pass,
          frame,
          qMin,
          qMax,
          layerMask,
          baseDrawFlags,
          extraBindings,
          overrideShader,
        );
      },
    );
    const unseededFlags = baseDrawFlags & ~DRAW_FLAG_SEEDED_DEPTH;
    const queues = frame.customShadowQueues;
    for (let i = 0; i < queues.length; i++) {
      const e = queues[i];
      if (
        e === undefined ||
        e.masked !== true ||
        hasCustomDepthPrepass(e) ||
        e.queue < minQ ||
        e.queue > maxQ
      ) {
        continue;
      }
      emitOpaqueRangeWithOverrideDirect(
        pass,
        frame,
        e.queue,
        e.queue,
        layerMask,
        unseededFlags,
        extraBindings,
        overrideShader,
      );
    }
    return;
  }
  emitOpaqueRangeWithOverrideDirect(
    pass,
    frame,
    minQ,
    maxQ,
    layerMask,
    baseDrawFlags,
    extraBindings,
    overrideShader,
  );
}

function collectCombinedCustomOpaqueQueues(
  frame: KernelStandardPipelineFrame,
): readonly { readonly queue: number }[] {
  const gbufQueues = frame.customGBufferQueues;
  const defQueues = frame.customDeferredGbufferQueues;
  const fssQueues = frame.customScreenShadowQueues;
  if (
    (gbufQueues === undefined || gbufQueues.length === 0) &&
    defQueues.length === 0 &&
    (fssQueues === undefined || fssQueues.length === 0)
  ) {
    return frame.customShadowQueues;
  }
  const seen = new Set<number>();
  const combined: { readonly queue: number }[] = [];
  appendUniqueCustomQueues(combined, seen, frame.customShadowQueues);
  appendUniqueCustomQueues(combined, seen, gbufQueues);
  appendUniqueCustomQueues(combined, seen, defQueues);
  appendUniqueCustomQueues(combined, seen, fssQueues);
  return combined;
}

interface ScreenShadowCustomQueueEntry {
  readonly queue: number;
  readonly screenShadowShaderKey?: KernelResourceKey | undefined;
  readonly screenShadowShaderId?: ShaderProgramId | undefined;
  readonly skinned?: boolean | undefined;
}

function appendScreenShadowCustomQueues(
  dst: ScreenShadowCustomQueueEntry[],
  seen: Set<number>,
  list: readonly ScreenShadowCustomQueueEntry[] | undefined,
): void {
  if (list === undefined) return;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e === undefined || seen.has(e.queue)) continue;
    if (hasPassShaderDescriptor(e.screenShadowShaderKey, e.screenShadowShaderId)) {
      seen.add(e.queue);
      dst.push({
        queue: e.queue,
        ...(e.screenShadowShaderKey === undefined
          ? {}
          : { screenShadowShaderKey: e.screenShadowShaderKey }),
        ...(e.screenShadowShaderId === undefined
          ? {}
          : { screenShadowShaderId: e.screenShadowShaderId }),
        ...(e.skinned === true ? { skinned: true } : {}),
      });
    }
  }
}

function collectCustomScreenShadowQueues(
  frame: KernelStandardPipelineFrame,
): readonly ScreenShadowCustomQueueEntry[] {
  const seen = new Set<number>();
  const combined: ScreenShadowCustomQueueEntry[] = [];
  appendScreenShadowCustomQueues(combined, seen, frame.customShadowQueues);
  appendScreenShadowCustomQueues(combined, seen, frame.customDeferredGbufferQueues);
  appendScreenShadowCustomQueues(combined, seen, frame.customScreenShadowQueues);
  return combined;
}

function emitCustomOpaqueShadowRange(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  rangeMin: number,
  rangeMax: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  defaultShader: ShaderProgramId | undefined,
  customShader: ShaderProgramId | undefined,
): void {
  const customQueues = collectCombinedCustomOpaqueQueues(frame);
  forEachUnexcludedQueueRange(
    rangeMin,
    rangeMax,
    customQueues,
    () => true,
    (qMin, qMax) => {
      emitOpaqueRangeWithOverride(
        pass,
        frame,
        qMin,
        qMax,
        layerMask,
        baseDrawFlags,
        extraBindings,
        defaultShader,
      );
    },
  );
  let cur = rangeMin;
  while (cur <= rangeMax) {
    let runStart = rangeMax + 1;
    for (let i = 0; i < customQueues.length; i++) {
      const q = customQueues[i]?.queue;
      if (q !== undefined && q >= cur && q < runStart) runStart = q;
    }
    if (runStart > rangeMax) break;
    let runEnd = runStart;
    while (runEnd < rangeMax && customQueues.some((e) => e?.queue === runEnd + 1)) {
      runEnd += 1;
    }
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      runStart,
      runEnd,
      layerMask,
      baseDrawFlags,
      extraBindings,
      customShader,
    );
    cur = runEnd + 2;
  }
}

function encodeSplitOpaqueRigid(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  shaders: ResolvedOpaque4BglShaders,
  fogSplit: OpaqueFogSplitFilter,
): void {
  const emit = (minQ: number, maxQ: number, sh: ShaderProgramId | undefined) =>
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      sh,
    );
  const emitWithCustom = (minQ: number, maxQ: number) =>
    emitCustomOpaqueShadowRange(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      shaders.rigidOpaque,
      shaders.rigidCustom,
    );
  if (fogSplit === 'unfogged-only') {
    emit(UNFOGGED_RIGID_OPAQUE_QUEUE, UNFOGGED_RIGID_OPAQUE_QUEUE, shaders.rigidOpaque);
    emit(UNFOGGED_RIGID_CUSTOM_QUEUE, UNFOGGED_RIGID_CUSTOM_QUEUE, shaders.rigidCustom);
    emit(UNFOGGED_RIGID_MASKED_QUEUE, UNFOGGED_RIGID_MASKED_QUEUE, shaders.rigidMasked);
    return;
  }
  if (fogSplit === 'fogged-only') {
    emitWithCustom(0, UNFOGGED_RIGID_OPAQUE_QUEUE - 1);
    emit(UNFOGGED_RIGID_MASKED_QUEUE + 1, 2345, shaders.rigidOpaque);
  } else {
    emitWithCustom(0, UNFOGGED_RIGID_OPAQUE_QUEUE);
    emit(UNFOGGED_RIGID_CUSTOM_QUEUE, UNFOGGED_RIGID_CUSTOM_QUEUE, shaders.rigidCustom);
    emit(UNFOGGED_RIGID_MASKED_QUEUE, UNFOGGED_RIGID_MASKED_QUEUE, shaders.rigidMasked);
    emit(UNFOGGED_RIGID_MASKED_QUEUE + 1, 2345, shaders.rigidOpaque);
  }
  emit(2346, 2346, shaders.rigidMasked);
  emit(2347, 2347, shaders.rigidCustom);
  emitWithCustom(2348, 2449);
  emit(2450, 2450, shaders.rigidMasked);
  emit(2491, 2500, shaders.rigidCustom);
}

function encodeSplitOpaqueSkinned(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  shaders: ResolvedOpaque4BglShaders,
  fogSplit: OpaqueFogSplitFilter,
): void {
  if (frame.skinnedObjectCount <= 0) return;
  const emit = (minQ: number, maxQ: number, sh: ShaderProgramId | undefined) =>
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      sh,
    );
  const emitWithCustom = (minQ: number, maxQ: number) =>
    emitCustomOpaqueShadowRange(
      pass,
      frame,
      minQ,
      maxQ,
      layerMask,
      baseDrawFlags,
      extraBindings,
      shaders.skinnedOpaque,
      shaders.skinnedCustom,
    );
  if (fogSplit === 'unfogged-only') {
    emit(UNFOGGED_SKINNED_OPAQUE_QUEUE, UNFOGGED_SKINNED_OPAQUE_QUEUE, shaders.skinnedOpaque);
    emit(UNFOGGED_SKINNED_CUSTOM_QUEUE, UNFOGGED_SKINNED_CUSTOM_QUEUE, shaders.skinnedCustom);
    emit(UNFOGGED_SKINNED_MASKED_QUEUE, UNFOGGED_SKINNED_MASKED_QUEUE, shaders.skinnedMasked);
    return;
  }
  if (fogSplit === 'fogged-only') {
    emitWithCustom(SKINNED_OPAQUE_QUEUE_MIN, UNFOGGED_SKINNED_OPAQUE_QUEUE - 1);
  } else {
    emitWithCustom(SKINNED_OPAQUE_QUEUE_MIN, UNFOGGED_SKINNED_OPAQUE_QUEUE);
    emit(UNFOGGED_SKINNED_CUSTOM_QUEUE, UNFOGGED_SKINNED_CUSTOM_QUEUE, shaders.skinnedCustom);
    emit(UNFOGGED_SKINNED_MASKED_QUEUE, UNFOGGED_SKINNED_MASKED_QUEUE, shaders.skinnedMasked);
  }
  emitWithCustom(UNFOGGED_SKINNED_MASKED_QUEUE + 1, 2488);
  emit(2489, 2489, shaders.skinnedCustom);
  emit(2490, 2490, shaders.skinnedMasked);
}

function encodeSplitOpaque4BglDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  shaders: ResolvedOpaque4BglShaders,
  fogSplit: OpaqueFogSplitFilter,
): void {
  if (
    fogSplit === 'fogged-only' &&
    (shaders.mode === 'none' || shaders.mode === 'override') &&
    shaders.rigidMasked === undefined
  ) {
    const ov = shaders.rigidOpaque;
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      0,
      UNFOGGED_RIGID_OPAQUE_QUEUE - 1,
      layerMask,
      baseDrawFlags,
      extraBindings,
      ov,
    );
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      UNFOGGED_RIGID_MASKED_QUEUE + 1,
      UNFOGGED_SKINNED_OPAQUE_QUEUE - 1,
      layerMask,
      baseDrawFlags,
      extraBindings,
      ov,
    );
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      UNFOGGED_SKINNED_MASKED_QUEUE + 1,
      2500,
      layerMask,
      baseDrawFlags,
      extraBindings,
      ov,
    );
    return;
  }
  encodeSplitOpaqueRigid(pass, frame, layerMask, baseDrawFlags, extraBindings, shaders, fogSplit);
  encodeSplitOpaqueSkinned(pass, frame, layerMask, baseDrawFlags, extraBindings, shaders, fogSplit);
}

function tryEncodeSpecializedOpaque4BglDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  qMin: number,
  qMax: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  overrideShader: ShaderProgramId | undefined,
  seeded: boolean,
  hasExplicitQueueRange: boolean,
  fogSplit: OpaqueFogSplitFilter,
): boolean {
  const opaqueShaders = resolveOpaque4BglShaders(frame, seeded);
  if (
    !hasExplicitQueueRange &&
    (opaqueShaders.mode === 'route-a' || opaqueShaders.mode === 'route-b' || fogSplit !== 'all')
  ) {
    encodeSplitOpaque4BglDraws(
      pass,
      frame,
      layerMask,
      baseDrawFlags,
      extraBindings,
      opaqueShaders,
      fogSplit,
    );
    return true;
  }
  const ezpmmOpaqueShader = resolveEzpmmOpaqueShader(frame, seeded, overrideShader, qMin, qMax);
  if (
    ezpmmOpaqueShader === undefined &&
    !(seeded && hasUnprepassedMaskedInRange(frame, qMin, qMax)) &&
    useIndirectOpaqueRows(frame) &&
    frame.encodeDirectRowIndirectDraws?.(pass, {
      queueMin: qMin,
      queueMax: qMax,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      overrideShader,
      passAttachmentId: 2,
      viewProj: frame.camera.viewProj,
      seededDepth: seeded,
    }) === true
  ) {
    return true;
  }
  if (ezpmmOpaqueShader !== undefined) {
    encodeEzpmmSeededOpaqueDraws(
      pass,
      frame,
      qMin,
      qMax,
      layerMask,
      baseDrawFlags,
      extraBindings,
      ezpmmOpaqueShader,
    );
    return true;
  }
  return false;
}

function maybeEmitTransparentCustomShadowQueues(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  explicitQueueRange: readonly [number, number] | undefined,
  layerMask: number,
  extraBindings: BindingSetId | 0,
  overrideField: { readonly overrideShader?: ShaderProgramId },
): void {
  if (
    !transparent ||
    explicitQueueRange === undefined ||
    explicitQueueRange[0] !== OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE ||
    frame.customShadowQueues.length === 0
  ) {
    return;
  }
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_FORWARD_TRANSPARENT,
    sortMode: SORT_BACK_TO_FRONT,
    drawFlags: DRAW_FLAG_INSTANCING,
    queueMin: 3900,
    queueMax: 3999,
    layerMask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    extraBindings,
    ...overrideField,
    passAttachmentId: 2,
  });
}

/** Select a light family at pipeline creation. Never infer row zero from a culled count. */
export function forwardLightVariant(
  lights: readonly KernelStandardLightInput[] | undefined,
  filter: number,
  counts?: KernelStandardPipelineFrame['forwardLightCounts'],
  reflections?: Pick<
    KernelStandardPipelineFrame,
    | 'forwardPrimaryCascades'
    | 'simpleMobileView'
    | 'ssrHistoryReadId'
    | 'deferredSsrConfig'
    | 'hasSceneReflectionBindings'
    | 'planarReflectionTextureId'
    | 'planarReflectionUniformBufferId'
  >,
): number {
  let lighting = 0;
  if (hasOnlyPrimaryDirectional(lights)) {
    lighting = FORWARD_PRIMARY_ONLY;
  } else if (lights && counts) {
    if (counts.admittedLocalLights === 0) lighting = FORWARD_NO_LOCALS;
    else if (counts.directionalCount <= 1) lighting = FORWARD_NO_EXTRA_DIRECTIONALS;
  }
  // The first history frame still owns a read slot. Avoid compiling a temporary
  // variant for a camera cut. Deferred SSR can also enable the same view field.
  const noInlineSsr =
    reflections?.ssrHistoryReadId === 0 && reflections.deferredSsrConfig?.enabled !== true;
  // A view can supply a planar capture independently of the shared scene.
  const noCaptures =
    reflections?.hasSceneReflectionBindings === false &&
    reflections.planarReflectionTextureId === 0 &&
    reflections.planarReflectionUniformBufferId === 0;
  return forwardPassVariant(
    filter,
    lighting,
    noInlineSsr,
    noCaptures,
    reflections?.simpleMobileView,
    reflections?.forwardPrimaryCascades,
  );
}

function resolveForwardSceneDrawFlags(
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  seeded: boolean,
  seededRetest: boolean,
): number {
  const seededFlag = seeded ? DRAW_FLAG_SEEDED_DEPTH : 0;
  if (transparent || (seeded && !seededRetest) || !frame.occlusionCandidates) {
    return DRAW_FLAG_INSTANCING | seededFlag;
  }
  return (
    DRAW_FLAG_INSTANCING |
    seededFlag |
    DRAW_FLAG_OCCLUSION_CANDIDATES |
    (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
  );
}

function encodeScene4BglDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  extraBindings: BindingSetId | 0,
  explicitRange: readonly [number, number] | undefined,
  explicitQueueRange?: readonly [number, number],
  fogSplit: OpaqueFogSplitFilter = 'all',
  transmissionStage?: TransmissionSceneStage,
  seededRetest = false,
): void {
  if (frame.skipScene4BglDraw) return;
  const layerMask = frame.camera.cullMask ?? 0xffff_ffff;
  const overrideField: { readonly overrideShader?: ShaderProgramId } =
    frame.overrideShaderId !== 0 ? { overrideShader: frame.overrideShaderId } : {};
  if (
    encodeCustomTransparentBucketDraws(
      pass,
      frame,
      transparent,
      layerMask,
      extraBindings,
      overrideField,
      explicitRange,
      explicitQueueRange,
      transmissionStage,
    )
  ) {
    return;
  }
  const qMin = explicitQueueRange?.[0] ?? (transparent ? 2501 : 0);
  const qMax = explicitQueueRange?.[1] ?? (transparent ? 5000 : 2500);
  const seeded = !transparent && frame.seededDepth === true;
  const baseDrawFlags =
    resolveForwardSceneDrawFlags(frame, transparent, seeded, seededRetest) |
    (transparent
      ? 0
      : forwardLightVariant(
          frame.lights,
          frame.forwardShadowFilter ?? 0,
          frame.forwardLightCounts,
          frame,
        ) << DRAW_PASS_VARIANT_SHIFT);
  if (
    !transparent &&
    tryEncodeSpecializedOpaque4BglDraws(
      pass,
      frame,
      qMin,
      qMax,
      layerMask,
      baseDrawFlags,
      extraBindings,
      overrideField.overrideShader,
      seeded,
      explicitQueueRange !== undefined,
      fogSplit,
    )
  ) {
    return;
  }
  maybeEmitTransparentCustomShadowQueues(
    pass,
    frame,
    transparent,
    explicitQueueRange,
    layerMask,
    extraBindings,
    overrideField,
  );
  if (!transparent && seeded && hasUnprepassedMaskedInRange(frame, qMin, qMax)) {
    emitOpaqueRangeWithOverride(
      pass,
      frame,
      qMin,
      qMax,
      layerMask,
      baseDrawFlags,
      extraBindings,
      overrideField.overrideShader,
    );
    return;
  }
  emitScene4BglDrawRange(
    pass,
    frame,
    transparent,
    qMin,
    qMax,
    layerMask,
    baseDrawFlags,
    extraBindings,
    overrideField,
  );
}

function emitScene4BglDrawRange(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  qMin: number,
  qMax: number,
  layerMask: number,
  baseDrawFlags: number,
  extraBindings: BindingSetId | 0,
  overrideField: { readonly overrideShader?: ShaderProgramId },
): void {
  const passTag = transparent ? PASS_TAG_FORWARD_TRANSPARENT : PASS_TAG_FORWARD_OPAQUE;
  const sortMode = transparent ? SORT_BACK_TO_FRONT : SORT_FRONT_TO_BACK;
  const emit = (queueMin: number, queueMax: number) => {
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag,
      sortMode,
      drawFlags: baseDrawFlags,
      queueMin,
      queueMax,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      ...overrideField,
      passAttachmentId: 2,
    });
  };
  if (transparent && frame.camera.fogStartsAtMirror === true) {
    forEachQueueRangeExcludingWater(qMin, qMax, emit);
    return;
  }
  emit(qMin, qMax);
}

function selectFallbackInstancedShader(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  variantFlags: number,
): ShaderProgramId {
  const isRouteB = !draw.transparent && frame.forwardScreenRoute === 'route-b';
  if (frame.getUniformPbrShader !== undefined) {
    return frame.getUniformPbrShader(
      isRouteB ? 'forward-screen-instanced' : 'instanced',
      variantFlags,
      standardForwardTextureMask(draw),
      frame.forwardShadowFilter,
      draw.uniformStandardOnly,
      draw.flatShading,
      usesDefaultUniformOpaqueInputs(draw),
      draw,
    );
  }
  if (
    isRouteB &&
    frame.shaders.uniformPbrForwardScreenInstanced !== undefined &&
    frame.shaders.uniformPbrForwardScreenInstanced !== 0
  ) {
    return frame.shaders.uniformPbrForwardScreenInstanced;
  }
  return frame.shaders.uniformPbrInstanced;
}

function encodeFallbackDraws(
  pass: KernelGraphRasterEncoder,
  fallbackBatches: readonly PreparedFallbackBatch[],
  batchCount: number,
): void {
  let activeShader: ShaderProgramId | undefined;
  let activeStateBits = -1;
  for (let i = 0; i < batchCount; i++) {
    const batch = fallbackBatches[i] as PreparedFallbackBatch;
    const draw = batch.draw;
    const shader = batch.shader;
    const stateBits = fallbackDrawRenderStateBits(draw);
    if (activeShader !== shader || activeStateBits !== stateBits) {
      pass.setShaderPipeline(shader, stateBits, 2, fallbackVertexLayoutId(draw));
      activeShader = shader;
      activeStateBits = stateBits;
    }
    pass.setBindGroup(0, batch.binding);
    pass.setVertexBuffer(0, draw.meshId);
    if (draw.uniformUvStream) pass.setVertexBuffer(1, draw.meshId, draw.uniformUvStream.offset);
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, batch.instanceCount, draw.firstIndex, draw.baseVertex, 0);
    } else {
      pass.draw(draw.vertexCount, batch.instanceCount, draw.firstVertex, 0);
    }
  }
}

function buildScene4BglBindingSet(
  res: KernelGraphFrameResources,
  shadowDepth: KernelGraphTextureHandle | undefined,
  envCubeTextureId: TextureId | undefined,
  slot2Tex: KernelGraphTextureHandle | undefined,
  forwardHzb: KernelGraphTextureHandle | undefined,
  ssrHistoryRead: KernelGraphTextureHandle | undefined,
  forwardSsaoMask: KernelGraphTextureHandle | undefined,
  spotShadowTextureId?: TextureId | undefined,
  pointShadowTextureId?: TextureId | undefined,
  volumetricFog3d?: KernelGraphTextureHandle | undefined,
): BindingSetId {
  const b = res.beginBindingSet();
  if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
  if (envCubeTextureId !== undefined) b.bindTexture(1, envCubeTextureId);
  if (slot2Tex !== undefined) res.bindTexture(b, 2, slot2Tex);
  if (forwardHzb !== undefined) res.bindTexture(b, 3, forwardHzb);
  if (ssrHistoryRead !== undefined) res.bindTexture(b, 4, ssrHistoryRead);
  if (forwardSsaoMask !== undefined) res.bindTexture(b, 5, forwardSsaoMask);
  if (spotShadowTextureId !== undefined) b.bindTexture(6, spotShadowTextureId);
  if (pointShadowTextureId !== undefined) b.bindTexture(7, pointShadowTextureId);
  if (volumetricFog3d !== undefined) res.bindTexture(b, 9, volumetricFog3d);
  return b.finish();
}

export function prepareScene4BglBindings(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  transparent: boolean,
  shadowDepth: KernelGraphTextureHandle | undefined,
  backdropTex: KernelGraphTextureHandle | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
  forwardHzb?: KernelGraphTextureHandle | undefined,
  ssrHistoryRead?: KernelGraphTextureHandle | undefined,
  forwardSsaoMask?: KernelGraphTextureHandle | undefined,
  volumetricFog3d?: KernelGraphTextureHandle | undefined,
): BindingSetId | 0 {
  const hasLocalShadows =
    frame.spotShadowTextureId !== undefined || frame.pointShadowTextureId !== undefined;
  const hasPassExtras =
    forwardHzb !== undefined ||
    ssrHistoryRead !== undefined ||
    forwardSsaoMask !== undefined ||
    volumetricFog3d !== undefined;
  if (backdropTex !== undefined || (transparent && (hasPassExtras || hasLocalShadows))) {
    return buildScene4BglBindingSet(
      res,
      shadowDepth,
      frame.envCubeTextureId,
      backdropTex,
      forwardHzb,
      ssrHistoryRead,
      forwardSsaoMask,
      frame.spotShadowTextureId,
      frame.pointShadowTextureId,
      volumetricFog3d,
    );
  }
  if (transparent) return 0;
  const hasOpaqueExtras =
    shadowDepth !== undefined ||
    hasLocalShadows ||
    frame.envCubeTextureId !== undefined ||
    contactMask !== undefined ||
    hasPassExtras;
  frame.shadowBindSet = hasOpaqueExtras
    ? buildScene4BglBindingSet(
        res,
        shadowDepth,
        frame.envCubeTextureId,
        contactMask,
        forwardHzb,
        ssrHistoryRead,
        forwardSsaoMask,
        frame.spotShadowTextureId,
        frame.pointShadowTextureId,
        volumetricFog3d,
      )
    : 0;
  return 0;
}

function resolveFallbackDrawsForPass(
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
): readonly KernelUniformFallbackDraw[] {
  if (
    transparent &&
    frame.oitEnabled === true &&
    frame.sortedTransparentFallbackDraws !== undefined
  ) {
    return frame.sortedTransparentFallbackDraws;
  }
  return frame.fallbackDraws;
}

function skipFallbackSceneDraw(
  draw: KernelUniformFallbackDraw,
  transparent: boolean,
  fogSplit: OpaqueFogSplitFilter,
): boolean {
  if (draw.transparent !== transparent) return true;
  if (transparent || fogSplit === 'all') return false;
  const isUnfogged = draw.fog === false;
  return fogSplit === 'unfogged-only' ? !isUnfogged : isUnfogged;
}

function prepareClusterLodOpaqueBindings(
  res: KernelGraphFrameResources,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  explicitQueueRange: readonly [number, number] | undefined,
  fogSplit: 'all' | 'fogged-only' | 'unfogged-only',
  out: BindingSetId[],
): void {
  if (!transparent && explicitQueueRange === undefined && fogSplit !== 'unfogged-only') {
    prepareClusterLodRowSliceBindings(res, frame.clusterLodMainPlan?.draws, out);
  } else {
    out.length = 0;
  }
}

function resolveDynamicTransparentSsrSources(
  hzb: KernelGraphTextureHandle | undefined,
  ssr: KernelGraphTextureHandle | undefined,
  fallback: TransparentDynamicGiSsrFallback | undefined,
) {
  if (fallback === undefined || fallback.isFrontLayerActive?.() !== false) return { hzb, ssr };
  if (fallback.useInlineSsrFallback?.() === false) return { hzb: undefined, ssr: undefined };
  return { hzb: fallback.hzb ?? hzb, ssr: fallback.ssrBackdrop ?? ssr };
}

interface TransparentDynamicGiSsrFallback {
  readonly hzb?: KernelGraphTextureHandle | undefined;
  readonly ssrBackdrop?: KernelGraphTextureHandle | undefined;
  readonly isFrontLayerActive?: (() => boolean) | undefined;
  readonly useInlineSsrFallback?: (() => boolean) | undefined;
}

function sceneDrawCommands(
  transparent: boolean,
  shadowDepth: KernelGraphTextureHandle | undefined,
  backdropTex?: KernelGraphTextureHandle,
  bucketRange?: (frame: KernelStandardPipelineFrame) => readonly [number, number] | undefined,
  contactMask?: KernelGraphTextureHandle,
  explicitQueueRange?: readonly [number, number],
  forwardHzb?: KernelGraphTextureHandle,
  ssrHistoryRead?: KernelGraphTextureHandle,
  forwardSsaoMask?: KernelGraphTextureHandle,
  spotShadowDepth?: KernelGraphTextureHandle,
  fogSplit: OpaqueFogSplitFilter = 'all',
  transmissionStage?: TransmissionSceneStage,
  volumetricFog3d?: KernelGraphTextureHandle,
  seededRetest = false,
  transparentSsrFallback?: TransparentDynamicGiSsrFallback,
): Pick<KernelGraphRasterPassDesc<KernelStandardPipelineFrame>, 'prepare' | 'encode'> {
  let fallbackBytes: Uint8Array | undefined;
  let fallbackScratch: Float32Array | undefined;
  let fallbackU32: Uint32Array | undefined;
  let pageScratch: Float32Array | undefined;
  let pageBytes: Uint8Array | undefined;
  const skinCache = createFallbackSkinSliceCache();
  const fallbackBatches: PreparedFallbackBatch[] = [];
  let fallbackBatchCount = 0;
  const opaqueSliceScratch: KernelUniformFallbackDraw[] = [];
  const opaqueVisitedScratch = new Uint8Array(FALLBACK_INSTANCE_PAGE_SIZE);
  const singleGroupScratch: KernelUniformFallbackDraw[] = [];
  const customBindings: BindingSetId[] = [];
  const clusterRowSliceBgs: BindingSetId[] = [];
  let passExtraBindSet: BindingSetId | 0 = 0;
  const trimUnusedFallbackBatches = (): void => {
    // Drop stale draw/binding/shader references when a frame emits fewer batches.
    if (fallbackBatches.length > fallbackBatchCount) {
      fallbackBatches.length = fallbackBatchCount;
    }
  };
  const pushFallbackBatch = (
    frame: KernelStandardPipelineFrame,
    draw: KernelUniformFallbackDraw,
    binding: BindingSetId,
    instanceCount: number,
    instanced: boolean,
    variantFlags: number,
  ): void => {
    const shader = instanced
      ? selectFallbackInstancedShader(frame, draw, variantFlags)
      : selectFallbackShader(frame, draw, variantFlags);
    const slot = fallbackBatches[fallbackBatchCount];
    if (slot !== undefined) {
      slot.draw = draw;
      slot.binding = binding;
      slot.instanceCount = instanceCount;
      slot.instanced = instanced;
      slot.variantFlags = variantFlags;
      slot.shader = shader;
    } else {
      fallbackBatches.push({ draw, binding, instanceCount, instanced, variantFlags, shader });
    }
    fallbackBatchCount += 1;
  };
  const ensurePageScratch = () => {
    pageScratch ??= new Float32Array(FALLBACK_INSTANCE_PAGE_SIZE * 16);
    pageBytes ??= new Uint8Array(pageScratch.buffer);
    return { scratch: pageScratch, bytes: pageBytes };
  };
  const tryBatchOpaqueSlice = (
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    draws: readonly KernelUniformFallbackDraw[],
    di: number,
    total: number,
    sceneSlice: { readonly offset: number; readonly length: number },
    variantFlags: number,
    fbScratch: Float32Array,
    fbU32: Uint32Array,
    fbBytes: Uint8Array,
  ): number | undefined => {
    let sliceLen = 0;
    let cursor = di;
    while (sliceLen < FALLBACK_INSTANCE_PAGE_SIZE && cursor < total) {
      const candidate = draws[cursor] as KernelUniformFallbackDraw;
      if (skipFallbackSceneDraw(candidate, false, fogSplit)) {
        cursor += 1;
        continue;
      }
      if (!isFallbackDrawInstancingEligible(candidate)) break;
      opaqueSliceScratch[sliceLen++] = candidate;
      cursor += 1;
    }
    if (sliceLen === 1) {
      const rep = opaqueSliceScratch[0] as KernelUniformFallbackDraw;
      opaqueSliceScratch.length = 0;
      singleGroupScratch.length = 1;
      singleGroupScratch[0] = rep;
      const usePage = usesOpaqueInstancePage(singleGroupScratch, draws, di, cursor);
      singleGroupScratch.length = 0;
      if (!usePage) return undefined;
      packUniformDrawScratch(fbScratch, rep, 0, fbU32);
      const u = res.writeUniform(fbBytes);
      const pg = ensurePageScratch();
      pg.scratch.set(rep.worldMatrix, 0);
      const pageSlice = res.writeUniform(pg.bytes);
      const binding = bindFallbackDrawResources(
        frame,
        res,
        rep,
        u,
        sceneSlice,
        shadowDepth,
        contactMask,
        variantFlags,
        undefined,
        pageSlice,
        forwardHzb,
        forwardSsaoMask,
        ssrHistoryRead,
        spotShadowDepth,
      );
      pushFallbackBatch(frame, rep, binding, 1, true, variantFlags);
      return cursor;
    }
    opaqueVisitedScratch.fill(0, 0, sliceLen);
    for (let si = 0; si < sliceLen; si++) {
      if (opaqueVisitedScratch[si] !== 0) continue;
      const rep = opaqueSliceScratch[si] as KernelUniformFallbackDraw;
      opaqueVisitedScratch[si] = 1;
      let groupLen = 1;
      for (let sj = si + 1; sj < sliceLen; sj++) {
        if (opaqueVisitedScratch[sj] !== 0) continue;
        const cand = opaqueSliceScratch[sj] as KernelUniformFallbackDraw;
        if (!canBatchFallbackDraws(rep, cand)) continue;
        if (groupLen === 1) {
          const pg = ensurePageScratch();
          pg.scratch.set(rep.worldMatrix, 0);
        }
        (pageScratch as Float32Array).set(cand.worldMatrix, groupLen * 16);
        groupLen += 1;
        opaqueVisitedScratch[sj] = 1;
      }
      packUniformDrawScratch(fbScratch, rep, 0, fbU32);
      const u = res.writeUniform(fbBytes);
      let pageSlice: { readonly offset: number; readonly length: number } | undefined;
      if (groupLen > 1) {
        pageSlice = res.writeUniform(pageBytes as Uint8Array);
      } else {
        singleGroupScratch.length = 1;
        singleGroupScratch[0] = rep;
        const usePage = usesOpaqueInstancePage(singleGroupScratch, draws, di, cursor);
        singleGroupScratch.length = 0;
        if (usePage) {
          const pg = ensurePageScratch();
          pg.scratch.set(rep.worldMatrix, 0);
          pageSlice = res.writeUniform(pg.bytes);
        }
      }
      const binding = bindFallbackDrawResources(
        frame,
        res,
        rep,
        u,
        sceneSlice,
        shadowDepth,
        contactMask,
        variantFlags,
        undefined,
        pageSlice,
        forwardHzb,
        forwardSsaoMask,
        ssrHistoryRead,
        spotShadowDepth,
      );
      pushFallbackBatch(frame, rep, binding, groupLen, pageSlice !== undefined, variantFlags);
    }
    opaqueSliceScratch.length = 0;
    return cursor;
  };
  const tryBatchTransparentRun = (
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    draws: readonly KernelUniformFallbackDraw[],
    draw: KernelUniformFallbackDraw,
    di: number,
    total: number,
    sceneSlice: { readonly offset: number; readonly length: number },
    variantFlags: number,
    fbScratch: Float32Array,
    fbU32: Uint32Array,
    fbBytes: Uint8Array,
  ): number | undefined => {
    let count = 1;
    let next = di + 1;
    while (count < FALLBACK_INSTANCE_PAGE_SIZE && next < total) {
      const candidate = draws[next] as KernelUniformFallbackDraw;
      if (candidate.transparent !== transparent) {
        next += 1;
        continue;
      }
      if (!isFallbackDrawInstancingEligible(candidate) || !canBatchFallbackDraws(draw, candidate)) {
        break;
      }
      count += 1;
      next += 1;
    }
    if (count <= 1) return undefined;
    const pg = ensurePageScratch();
    let packed = 0;
    let cursor = di;
    while (packed < count && cursor < total) {
      const member = draws[cursor] as KernelUniformFallbackDraw;
      cursor += 1;
      if (member.transparent !== transparent) continue;
      pg.scratch.set(member.worldMatrix, packed * 16);
      packed += 1;
    }
    packUniformDrawScratch(fbScratch, draw, 0, fbU32);
    const u = res.writeUniform(fbBytes);
    const pageSlice = res.writeUniform(pg.bytes);
    const binding = bindFallbackDrawResources(
      frame,
      res,
      draw,
      u,
      sceneSlice,
      shadowDepth,
      undefined,
      variantFlags,
      undefined,
      pageSlice,
      undefined,
      undefined,
      undefined,
      spotShadowDepth,
    );
    pushFallbackBatch(frame, draw, binding, count, true, variantFlags);
    return cursor;
  };
  return {
    prepare(frame, res) {
      prepareCustomDraws(
        transparent ? frame.customTransparentDraws : frame.customOpaqueDraws,
        res,
        customBindings,
      );
      if (frame.supportsScene4Bgl) {
        prepareClusterLodOpaqueBindings(
          res,
          frame,
          transparent,
          explicitQueueRange,
          fogSplit,
          clusterRowSliceBgs,
        );
        const dynSsr = resolveDynamicTransparentSsrSources(
          forwardHzb,
          ssrHistoryRead,
          transparentSsrFallback,
        );
        const extra = prepareScene4BglBindings(
          frame,
          res,
          transparent,
          shadowDepth,
          backdropTex,
          contactMask,
          dynSsr.hzb,
          dynSsr.ssr,
          forwardSsaoMask,
          volumetricFog3d,
        );
        passExtraBindSet = extra;
        return;
      }
      fallbackBatchCount = 0;
      clearFallbackSkinSliceCache(skinCache);
      fallbackScratch ??= new Float32Array(FALLBACK_UBO_FLOATS);
      fallbackU32 ??= new Uint32Array(fallbackScratch.buffer);
      fallbackBytes ??= new Uint8Array(fallbackScratch.buffer);
      let sceneSlice: { readonly offset: number; readonly length: number } | undefined;
      const viewFlags = resolveUniformPbrFeatureFlags(
        frame,
        transparent,
        forwardHzb,
        ssrHistoryRead,
        contactMask,
        forwardSsaoMask,
      );
      const draws = resolveFallbackDrawsForPass(frame, transparent);
      const total = draws.length;
      const canPage =
        frame.getUniformPbrShader !== undefined || frame.shaders.uniformPbrInstanced !== 0;
      let di = 0;
      while (di < total) {
        const draw = draws[di] as KernelUniformFallbackDraw;
        if (skipFallbackSceneDraw(draw, transparent, fogSplit)) {
          di += 1;
          continue;
        }
        const variantFlags =
          (uniformMaterialPlane(draw) === undefined ? viewFlags : viewFlags & ~UNIFORM_NO_CLIP) |
          forwardDfgFlags(frame, draw, viewFlags);
        sceneSlice ??= res.writeUniform(frame.fallbackSceneUboBytes);
        if (canPage && isFallbackDrawInstancingEligible(draw)) {
          const nextIdx = !transparent
            ? tryBatchOpaqueSlice(
                frame,
                res,
                draws,
                di,
                total,
                sceneSlice,
                variantFlags,
                fallbackScratch,
                fallbackU32,
                fallbackBytes,
              )
            : tryBatchTransparentRun(
                frame,
                res,
                draws,
                draw,
                di,
                total,
                sceneSlice,
                variantFlags,
                fallbackScratch,
                fallbackU32,
                fallbackBytes,
              );
          if (nextIdx !== undefined) {
            di = nextIdx;
            continue;
          }
        }
        packUniformDrawScratch(fallbackScratch, draw, 0, fallbackU32);
        const u = res.writeUniform(fallbackBytes);
        const skinSlice = resolveFallbackSkinUniformSlice(res, draw, skinCache);
        const binding = bindFallbackDrawResources(
          frame,
          res,
          draw,
          u,
          sceneSlice,
          shadowDepth,
          transparent ? undefined : contactMask,
          variantFlags,
          skinSlice,
          undefined,
          transparent ? undefined : forwardHzb,
          transparent ? undefined : forwardSsaoMask,
          transparent ? undefined : ssrHistoryRead,
          spotShadowDepth,
        );
        pushFallbackBatch(frame, draw, binding, 1, false, variantFlags);
        di += 1;
      }
      trimUnusedFallbackBatches();
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      if (frame.stencilRef !== undefined) {
        pass.setStencilReference(frame.stencilRef);
      }
      const customDraws = transparent ? frame.customTransparentDraws : frame.customOpaqueDraws;
      encodeCustomDraws(pass, customDraws, customBindings, true);
      if (frame.supportsScene4Bgl) {
        const extraBindings = passExtraBindSet !== 0 ? passExtraBindSet : frame.shadowBindSet;
        encodeScene4BglDraws(
          pass,
          frame,
          transparent,
          extraBindings,
          bucketRange?.(frame),
          explicitQueueRange,
          fogSplit,
          transmissionStage,
          seededRetest,
        );
        if (!transparent && clusterRowSliceBgs.length > 0) {
          // Cluster draws bypass the ordinary queue split. Preserve its material
          // overrides for custom queues and the explicit debug override above them.
          const screenShader =
            frame.overrideShaderId === 0 && frame.forwardScreenRoute === 'route-b'
              ? frame.shaders.pbrForwardScreen
              : undefined;
          const custom = screenShader ? collectCombinedCustomOpaqueQueues(frame) : undefined;
          encodeClusterLodPairedIndirectDraws(
            pass,
            frame.clusterLodMainPlan?.draws,
            clusterRowSliceBgs,
            {
              consumer: 'forward',
              viewUniformOffset: frame.viewUniformOffset,
              extraBindings,
              overrideShader: screenShader ?? (frame.overrideShaderId || undefined),
              resolveDrawShader:
                screenShader && custom?.length
                  ? (draw) => {
                      for (const entry of custom) {
                        if (entry.queue === draw.baseQueue) return draw.shaderProgramId;
                      }
                      return screenShader;
                    }
                  : undefined,
              passAttachmentId: 2,
              seededDepth: frame.seededDepth === true,
            },
          );
        }
      } else {
        encodeFallbackDraws(pass, fallbackBatches, fallbackBatchCount);
      }
      encodeCustomDraws(pass, customDraws, customBindings, false);
    },
  };
}

function resolveUnifiedPrepassDrawFlags(
  frame: KernelStandardPipelineFrame,
  occlusionEnabled: boolean,
): number {
  if (!occlusionEnabled || !frame.occlusionCandidates) return DRAW_FLAG_INSTANCING;
  return (
    DRAW_FLAG_INSTANCING |
    DRAW_FLAG_OCCLUSION_CANDIDATES |
    (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
  );
}

function emitUnifiedDepthPrepassRigidUnfogged(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  mask: number,
  opaquePrepassShader: ShaderProgramId,
  hasCustomNonSkinnedPrepass: (entry: { readonly queue: number }) => boolean,
  drawFlags: number,
): void {
  const emitOpaque = (rangeMin: number, rangeMax: number) =>
    forEachUnexcludedQueueRange(
      rangeMin,
      rangeMax,
      frame.customShadowQueues,
      hasCustomNonSkinnedPrepass,
      (qMin, qMax) => {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags,
          queueMin: qMin,
          queueMax: qMax,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: opaquePrepassShader,
          passAttachmentId: 1,
        });
      },
    );
  if (frame.unfoggedOpaque !== true) {
    emitOpaque(0, 2345);
    return;
  }
  emitOpaque(0, UNFOGGED_RIGID_OPAQUE_QUEUE);
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_DEPTH_PREPASS,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags,
    queueMin: UNFOGGED_RIGID_CUSTOM_QUEUE,
    queueMax: UNFOGGED_RIGID_MASKED_QUEUE,
    layerMask: mask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    overrideShader: frame.shaders.depthPrepassMasked,
    passAttachmentId: 1,
  });
  emitOpaque(UNFOGGED_RIGID_MASKED_QUEUE + 1, 2345);
}

function emitUnifiedDepthPrepassSkinned(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  mask: number,
  hasClipping: boolean,
  hasCustomNonSkinnedPrepass: (entry: { readonly queue: number }) => boolean,
): void {
  const opaqueShader = hasClipping
    ? frame.shaders.depthPrepassMaskedSkinned
    : frame.shaders.depthPrepassSkinned;
  const emitBand = (rangeMin: number, rangeMax: number, overrideShader: ShaderProgramId) =>
    forEachUnexcludedQueueRange(
      rangeMin,
      rangeMax,
      frame.customShadowQueues,
      hasCustomNonSkinnedPrepass,
      (qMin, qMax) => {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: qMin,
          queueMax: qMax,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader,
          passAttachmentId: 1,
        });
      },
    );
  if (frame.unfoggedOpaque === true) {
    emitBand(SKINNED_OPAQUE_QUEUE_MIN, UNFOGGED_SKINNED_OPAQUE_QUEUE, opaqueShader);
    emitBand(
      UNFOGGED_SKINNED_CUSTOM_QUEUE,
      UNFOGGED_SKINNED_MASKED_QUEUE,
      frame.shaders.depthPrepassMaskedSkinned,
    );
    emitBand(UNFOGGED_SKINNED_MASKED_QUEUE + 1, 2488, opaqueShader);
  } else {
    emitBand(SKINNED_OPAQUE_QUEUE_MIN, 2488, opaqueShader);
  }
  emitBand(2489, SKINNED_OPAQUE_QUEUE_MAX, frame.shaders.depthPrepassMaskedSkinned);
}

/**
 * Unified Forward depth prepass (replaces `standard-contact-depth`, `standard-scene-surface-center`,
 * and `standard-forward-depth-prepass` with a single-authority writer supporting 1x, 4x MSAA,
 * stencil depth formats, position-only 12 B/vtx streams, alpha-masked cut-outs, custom depth
 * prepasses, skinned meshes, and WebGL2 uniform fallback).
 */
export function addUnifiedDepthPrepassRetest(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  depthTarget: KernelGraphTextureHandle,
  compositeOnly = false,
): Result<void, KernelError> {
  const depthHasStencil = depthFormatHasStencil(depthTarget.format);
  return builder.addRasterPass(passName, {
    when: (frame) => !compositeOnly && !frame.compositeOnly && frame.occlusionIndirect?.() === true,
    colorAttachments: [],
    depthAttachment: {
      target: depthTarget,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
      pass.drawOcclusionRetest();
    },
  });
}

export function addUnifiedDepthPrepass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  depthTarget: KernelGraphTextureHandle,
  usePositionOnly = true,
  compositeOnly = false,
  occlusionEnabled = false,
): Result<void, KernelError> {
  const depthHasStencil = depthFormatHasStencil(depthTarget.format);
  const fbDepthF32 = new Float32Array(FALLBACK_DEPTH_UBO_FLOATS);
  const fbDepthBytes = new Uint8Array(fbDepthF32.buffer);
  const fbDepthPageScratch: FallbackDepthPageScratch = {};
  const fbDepthBatches: PreparedFallbackDepthBatch[] = [];
  const clusterPrepassRowBgs: BindingSetId[] = [];
  return builder.addRasterPass(passName, {
    ...(compositeOnly ? { when: () => false } : {}),
    colorAttachments: [],
    depthAttachment: {
      target: depthTarget,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? { stencilLoadOp: 'clear' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    prepare(frame, res) {
      if (frame.supportsScene4Bgl) {
        prepareClusterLodRowSliceBindings(
          res,
          frame.clusterLodMainPlan?.draws,
          clusterPrepassRowBgs,
        );
        return;
      }
      prepareFallbackDepthDraws(
        frame,
        res,
        frame.camera.viewProj,
        false,
        fbDepthF32,
        fbDepthBytes,
        fbDepthBatches,
        frame.shaders.fallbackDepthPrepassInstanced !== 0,
        fbDepthPageScratch,
      );
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      if (!frame.supportsScene4Bgl) {
        encodeFallbackDepthDraws(
          pass,
          fbDepthBatches,
          frame.shaders.fallbackDepthPrepass,
          frame.shaders.fallbackDepthPrepassInstanced,
          frame.shaders.fallbackDepthPrepassSkinned,
          frame.shaders.fallbackDepthPrepassMasked,
          frame.shaders.fallbackDepthPrepassMaskedSkinned,
        );
        return;
      }
      if (frame.skipScene4BglDraw) return;
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const hasClipping =
        frame.camera.clippingPlane !== undefined ||
        frame.camera.clippingPlane1 !== undefined ||
        frame.hasMaterialClipping === true ||
        frame.camera.hasLodTransition === true;
      const opaquePrepassShader = hasClipping
        ? frame.shaders.depthPrepassMasked
        : usePositionOnly
          ? frame.shaders.depthPositionOnly
          : frame.shaders.depthPrepass;
      // Custom queues with a dedicated depth-prepass shader are drawn in the custom loop below;
      // custom masked/discard-capable queues WITHOUT a dedicated depth-prepass shader (e.g. foliage
      // cutout materials with custom shadow/surface shaders) MUST be skipped by position-only/opaque
      // prepass so alpha=0 cutout texels never pre-write depth and leave black halos in the color pass.
      const excludeFromDefaultPrepass = (entry: { readonly queue: number }) => {
        const full = entry as KernelStandardPipelineFrame['customShadowQueues'][number];
        return hasCustomDepthPrepass(full) || full.masked === true;
      };
      const rigidDrawFlags = resolveUnifiedPrepassDrawFlags(frame, occlusionEnabled);
      emitUnifiedDepthPrepassRigidUnfogged(
        pass,
        frame,
        mask,
        opaquePrepassShader,
        excludeFromDefaultPrepass,
        rigidDrawFlags,
      );
      forEachUnexcludedQueueRange(
        2348,
        2449,
        frame.customShadowQueues,
        excludeFromDefaultPrepass,
        (qMin, qMax) => {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_DEPTH_PREPASS,
            sortMode: SORT_FRONT_TO_BACK,
            drawFlags: rigidDrawFlags,
            queueMin: qMin,
            queueMax: qMax,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            overrideShader: opaquePrepassShader,
            passAttachmentId: 1,
          });
        },
      );
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: rigidDrawFlags,
        queueMin: 2346,
        queueMax: 2347,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: frame.shaders.depthPrepassMasked,
        passAttachmentId: 1,
      });
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: rigidDrawFlags,
        queueMin: 2450,
        queueMax: 2450,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: frame.shaders.depthPrepassMasked,
        passAttachmentId: 1,
      });
      for (let q = 0; q < frame.customShadowQueues.length; q++) {
        const entry = frame.customShadowQueues[q];
        if (entry === undefined || entry.queue > 2500) continue;
        const skinnedQueue = isSkinnedOpaqueQueue(entry.queue);
        if (skinnedQueue && frame.skinnedObjectCount <= 0) continue;
        if (!hasCustomDepthPrepass(entry)) continue;
        const resolved = resolveShaderForPass(frame, {
          shaderKey: entry.depthPrepassShaderKey,
          shaderId: entry.depthPrepassShaderId,
          fallback: () =>
            skinnedQueue
              ? frame.shaders.depthPrepassMaskedSkinned
              : frame.shaders.depthPrepassMasked,
        });
        if (resolved.shaderId === undefined) continue;
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: entry.queue,
          queueMax: entry.queue,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: resolved.shaderId,
          passAttachmentId: 1,
        });
      }
      forEachUnexcludedQueueRange(
        2491,
        2500,
        frame.customShadowQueues,
        excludeFromDefaultPrepass,
        (qMin, qMax) => {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_DEPTH_PREPASS,
            sortMode: SORT_MATERIAL_PSO,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: qMin,
            queueMax: qMax,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            overrideShader: hasClipping
              ? frame.shaders.depthPrepassMasked
              : frame.shaders.depthPrepass,
            passAttachmentId: 1,
          });
        },
      );
      if (frame.skinnedObjectCount > 0) {
        emitUnifiedDepthPrepassSkinned(pass, frame, mask, hasClipping, excludeFromDefaultPrepass);
      }
      if (clusterPrepassRowBgs.length > 0) {
        encodeClusterLodPairedIndirectDraws(
          pass,
          frame.clusterLodMainPlan?.draws,
          clusterPrepassRowBgs,
          {
            consumer: 'depth',
            viewUniformOffset: frame.viewUniformOffset,
            extraBindings: 0,
            overrideShader: opaquePrepassShader,
            passAttachmentId: 1,
          },
        );
      }
    },
  });
}

export function addSsrSceneColorHistoryPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcColor: KernelGraphTextureHandle,
  dstHistory: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let histBg = 0;
  return builder.addRasterPass('ssr-scene-color-history', {
    when: (frame) => !frame.compositeOnly && frame.ssrHistoryWriteId !== 0,
    reads: [srcColor],
    colorAttachments: [
      { target: dstHistory, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      histBg = b.finish();
    },
    encode(pass, frame) {
      if (histBg === 0) return;
      pass.drawFullscreen(frame.shaders.ssrHistoryCopy, histBg as BindingSetId);
    },
  });
}

export function addContactShadowMaskPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  screenDepth: KernelGraphTextureHandle,
  contactMask: KernelGraphTextureHandle,
  compositeOnly = false,
): Result<void, KernelError> {
  const depthView = builder.view(screenDepth, { aspect: 'depth-only' });
  let maskBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('standard-contact-mask', {
    ...(compositeOnly ? { when: () => false } : {}),
    reads: [depthView],
    colorAttachments: [
      { target: contactMask, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.contactShadowUboBytes);
      const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      maskBg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.contactShadowMask, maskBg);
    },
  });
}

export function ensurePostProcessCoveragePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const needsOutputDepth = features.some(
    (f) =>
      f.enabled !== false &&
      f.needsOutputDepth === true &&
      (f.stage === 'post' || f.stage === 'after-tonemap'),
  );
  if (!needsOutputDepth) return ok(undefined);
  if (allocated.targets.extras?.['output-depth'] !== undefined) return ok(undefined);
  const depthRes = builder.createTexture('standard-post-process-coverage-depth', {
    format: 'depth32float',
  });
  if (!depthRes.ok) return depthRes;
  const passRes = builder.addRasterPass('standard-post-process-coverage', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [],
    depthAttachment: {
      target: depthRes.value,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      const viewOffset = frame.unjitteredViewUniformOffset ?? frame.viewUniformOffset;
      const viewLength = frame.unjitteredViewUniformLength ?? frame.viewUniformLength;
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const covViewProj = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
      const tryIndirectCoverage = (
        queueMin: number,
        queueMax: number,
        overrideShader: ShaderProgramId,
      ): boolean =>
        frame.geometryLane !== 'direct' &&
        frame.encodeDirectRowIndirectDraws?.(pass, {
          queueMin,
          queueMax,
          layerMask: mask,
          viewUniformOffset: viewOffset,
          viewUniformLength: viewLength,
          extraBindings: 0,
          overrideShader,
          passAttachmentId: 1,
          viewProj: covViewProj,
        }) === true;
      forEachUnexcludedQueueRange(
        0,
        2449,
        frame.customShadowQueues,
        () => true,
        (qMin, qMax) => {
          if (!tryIndirectCoverage(qMin, qMax, frame.shaders.depthPrepassMasked)) {
            pass.drawRenderers({
              cullId: frame.mainCullId,
              passTag: PASS_TAG_DEPTH_PREPASS,
              sortMode: SORT_FRONT_TO_BACK,
              drawFlags: DRAW_FLAG_INSTANCING,
              queueMin: qMin,
              queueMax: qMax,
              layerMask: mask,
              viewUniformOffset: viewOffset,
              viewUniformLength: viewLength,
              overrideShader: frame.shaders.depthPrepassMasked,
              passAttachmentId: 1,
            });
          }
        },
      );
      if (!tryIndirectCoverage(2450, 2450, frame.shaders.depthPrepassMasked)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2450,
          queueMax: 2450,
          layerMask: mask,
          viewUniformOffset: viewOffset,
          viewUniformLength: viewLength,
          overrideShader: frame.shaders.depthPrepassMasked,
          passAttachmentId: 1,
        });
      }
      for (let q = 0; q < frame.customShadowQueues.length; q++) {
        const entry = frame.customShadowQueues[q];
        if (entry === undefined || entry.queue > 2500) continue;
        const skinnedQueue = isSkinnedOpaqueQueue(entry.queue);
        if (skinnedQueue && frame.skinnedObjectCount <= 0) continue;
        const resolved = resolveShaderForPass(frame, {
          shaderKey: entry.depthPrepassShaderKey,
          shaderId: entry.depthPrepassShaderId,
          fallback: () =>
            skinnedQueue
              ? frame.shaders.depthPrepassMaskedSkinned
              : frame.shaders.depthPrepassMasked,
        });
        if (resolved.shaderId === undefined) continue;
        const shader = resolved.shaderId;
        if (!tryIndirectCoverage(entry.queue, entry.queue, shader)) {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_DEPTH_PREPASS,
            sortMode: SORT_MATERIAL_PSO,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: entry.queue,
            queueMax: entry.queue,
            layerMask: mask,
            viewUniformOffset: viewOffset,
            viewUniformLength: viewLength,
            overrideShader: shader,
            passAttachmentId: 1,
          });
        }
      }
      forEachUnexcludedQueueRange(
        2491,
        2500,
        frame.customShadowQueues,
        () => true,
        (qMin, qMax) => {
          if (!tryIndirectCoverage(qMin, qMax, frame.shaders.depthPrepass)) {
            pass.drawRenderers({
              cullId: frame.mainCullId,
              passTag: PASS_TAG_DEPTH_PREPASS,
              sortMode: SORT_MATERIAL_PSO,
              drawFlags: DRAW_FLAG_INSTANCING,
              queueMin: qMin,
              queueMax: qMax,
              layerMask: mask,
              viewUniformOffset: viewOffset,
              viewUniformLength: viewLength,
              overrideShader: frame.shaders.depthPrepass,
              passAttachmentId: 1,
            });
          }
        },
      );
    },
  });
  if (!passRes.ok) return passRes;
  allocated.targets.setExtra('output-depth', depthRes.value);
  return ok(undefined);
}

export function addForwardDepthPrepass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  _hasStencil: boolean,
  usePositionOnly = true,
  compositeOnly = false,
): Result<void, KernelError> {
  return addUnifiedDepthPrepass(
    builder,
    'standard-scene-surface-data',
    mainDepth,
    usePositionOnly,
    compositeOnly,
  );
}

function emitForwardScreenShadowQueueRange(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  mask: number,
  maskBindSet: BindingSetId | 0,
  drawFlags: number,
  queueMin: number,
  queueMax: number,
  sortMode: 0 | 1 | 2 | 3,
  overrideShader?: ShaderProgramId,
): void {
  const usedIndirect =
    frame.geometryLane !== 'direct' &&
    frame.encodeDirectRowIndirectDraws?.(pass, {
      queueMin,
      queueMax,
      layerMask: mask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings: maskBindSet,
      overrideShader,
      passAttachmentId: 2,
      viewProj: frame.camera.viewProj,
      seededDepth: true,
    }) === true;
  if (usedIndirect) return;
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_FORWARD_OPAQUE,
    sortMode,
    drawFlags,
    queueMin,
    queueMax,
    layerMask: mask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    extraBindings: maskBindSet,
    ...(overrideShader === undefined ? {} : { overrideShader }),
    passAttachmentId: 2,
  });
}

export function addForwardScreenShadowOpaquePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  forwardShadowMask: KernelGraphTextureHandle,
  hasBackgroundPass: boolean,
  hasStencil: boolean,
  lightFunctionAtlas?: KernelGraphTextureHandle,
  compositeOnly = false,
): Result<void, KernelError> {
  const depthHasStencil = hasStencil || depthFormatHasStencil(mainDepth.format);
  const reads: KernelGraphTextureHandle[] = [forwardShadowMask];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  let maskBindSet: BindingSetId | 0 = 0;
  const customBindings: BindingSetId[] = [];
  const clusterFssRowBgs: BindingSetId[] = [];
  return builder.addRasterPass('standard-forward-opaque', {
    ...(compositeOnly ? { when: () => false } : {}),
    reads,
    colorAttachments: colorTargets.map((target, idx) => {
      const resolveTarget = resolveTargets?.[idx];
      return {
        target,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        loadOp: hasBackgroundPass && idx === 0 ? ('load' as const) : ('clear' as const),
        storeOp: resolveTarget !== undefined ? ('auto' as const) : ('store' as const),
        clearColor: (frame: KernelStandardPipelineFrame) => frame.clearColor,
      };
    }),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    prepare(frame, res) {
      prepareCustomDraws(frame.customOpaqueDraws, res, customBindings);
      prepareScene4BglBindings(frame, res, false, shadowDepth, undefined, undefined);
      const b = res.beginBindingSet();
      if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
      if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
      res.bindTexture(b, 2, forwardShadowMask);
      // 2D PMREM prefilter is supplied via `setForwardScreenPrefilter(...)`; slot 6 in
      // extraBindings is reserved for `spot_shadow` (`texture_depth_2d_array`, binding 22).
      maskBindSet = b.finish();
      prepareClusterLodRowSliceBindings(res, frame.clusterLodMainPlan?.draws, clusterFssRowBgs);
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      if (frame.stencilRef !== undefined) {
        pass.setStencilReference(frame.stencilRef);
      }
      encodeCustomDraws(pass, frame.customOpaqueDraws, customBindings, true);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const drawFlags = DRAW_FLAG_INSTANCING | DRAW_FLAG_SEEDED_DEPTH;
      const screenShadowQueues = collectCustomScreenShadowQueues(frame);
      const hasCustomScreenShadow = (entry: { readonly queue: number }) => {
        const full = entry as ScreenShadowCustomQueueEntry;
        return hasPassShaderDescriptor(full.screenShadowShaderKey, full.screenShadowShaderId);
      };
      forEachUnexcludedQueueRange(
        0,
        2449,
        screenShadowQueues,
        hasCustomScreenShadow,
        (qMin, qMax) => {
          emitForwardScreenShadowQueueRange(
            pass,
            frame,
            mask,
            maskBindSet,
            drawFlags,
            qMin,
            qMax,
            SORT_FRONT_TO_BACK,
            frame.shaders.forwardScreenShadowReceiver,
          );
        },
      );
      emitForwardScreenShadowQueueRange(
        pass,
        frame,
        mask,
        maskBindSet,
        drawFlags,
        2450,
        2450,
        SORT_MATERIAL_PSO,
        frame.shaders.forwardScreenShadowReceiver,
      );
      for (let q = 0; q < screenShadowQueues.length; q++) {
        const entry = screenShadowQueues[q];
        if (entry === undefined || entry.queue > 2500) continue;
        if (
          (entry.skinned === true || isSkinnedOpaqueQueue(entry.queue)) &&
          frame.skinnedObjectCount <= 0
        ) {
          continue;
        }
        const resolved = resolveShaderForPass(frame, {
          shaderKey: entry.screenShadowShaderKey,
          shaderId: entry.screenShadowShaderId,
          fallback: () => frame.shaders.forwardScreenShadowReceiver,
        });
        if (resolved.shaderId === undefined) continue;
        emitForwardScreenShadowQueueRange(
          pass,
          frame,
          mask,
          maskBindSet,
          drawFlags,
          entry.queue,
          entry.queue,
          SORT_MATERIAL_PSO,
          resolved.shaderId,
        );
      }
      forEachUnexcludedQueueRange(
        2491,
        2500,
        screenShadowQueues,
        hasCustomScreenShadow,
        (qMin, qMax) => {
          emitForwardScreenShadowQueueRange(
            pass,
            frame,
            mask,
            maskBindSet,
            drawFlags,
            qMin,
            qMax,
            SORT_MATERIAL_PSO,
          );
        },
      );
      if (frame.skinnedObjectCount > 0) {
        forEachUnexcludedQueueRange(
          SKINNED_OPAQUE_QUEUE_MIN,
          SKINNED_OPAQUE_QUEUE_MAX,
          screenShadowQueues,
          hasCustomScreenShadow,
          (qMin, qMax) => {
            emitForwardScreenShadowQueueRange(
              pass,
              frame,
              mask,
              maskBindSet,
              drawFlags,
              qMin,
              qMax,
              SORT_MATERIAL_PSO,
            );
          },
        );
      }
      encodeCustomDraws(pass, frame.customOpaqueDraws, customBindings, false);
      if (clusterFssRowBgs.length > 0) {
        encodeClusterLodPairedIndirectDraws(
          pass,
          frame.clusterLodMainPlan?.draws,
          clusterFssRowBgs,
          {
            consumer: 'forward',
            viewUniformOffset: frame.viewUniformOffset,
            extraBindings: maskBindSet,
            overrideShader: frame.shaders.forwardScreenShadowReceiver,
            passAttachmentId: 2,
            seededDepth: true,
          },
        );
      }
    },
  });
}

export function addDirectMergedScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  const opaqueCmds = sceneDrawCommands(
    false,
    allocated.shadowDepth,
    undefined,
    undefined,
    allocated.contactMask,
    undefined,
    undefined,
    undefined,
    undefined,
    allocated.spotShadowDepth,
  );
  const transpCmds = topology.hasTransparent
    ? sceneDrawCommands(
        true,
        allocated.shadowDepth,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        allocated.spotShadowDepth,
      )
    : undefined;
  let bgSet = 0;
  let bgMode: 'none' | 'cube' | '2d' | 'skybox' = 'none';
  const reads: KernelGraphTextureHandle[] = [];
  if (allocated.shadowDepth !== undefined) reads.push(allocated.shadowDepth);
  if (allocated.spotShadowDepth !== undefined) reads.push(allocated.spotShadowDepth);
  if (allocated.pointShadowDepth !== undefined) reads.push(allocated.pointShadowDepth);
  const lightFnAtlas = allocated.targets.extras['light-function-atlas'];
  if (lightFnAtlas !== undefined) reads.push(lightFnAtlas);
  const directImportedColor =
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
  const depthHasStencil = depthFormatHasStencil(allocated.mainDepth.format);
  return builder.addRasterPass('standard-forward-direct', {
    when: (frame) => !frame.compositeOnly,
    reads,
    colorAttachments: allocated.sceneColorTargets.map((target, idx) => {
      const resolveTarget = isMsaa ? allocated.resolveColorTargets?.[idx] : undefined;
      return {
        target,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        ...(directImportedColor
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'clear',
        storeOp: resolveTarget !== undefined ? 'discard' : 'store',
        clearColor: (frame) => frame.clearColor,
      };
    }),
    depthAttachment: {
      target: allocated.mainDepth,
      loadOp: 'clear',
      storeOp: 'discard',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? {
            stencilLoadOp: 'clear' as const,
            stencilStoreOp: 'discard' as const,
            clearStencil: 0,
          }
        : {}),
    },
    prepare(frame, res) {
      bgSet = 0;
      bgMode = 'none';
      if (topology.hasBackgroundTexture === true) {
        if (frame.backgroundCubeTextureId !== undefined) {
          const u = res.writeUniform(frame.backgroundCubeUboBytes);
          bgSet = res
            .beginBindingSet()
            .bindTextureView(0, frame.backgroundCubeTextureId, { dimension: 'cube' })
            .bindSampler(1, frame.postSampler)
            .bindUniformSlice(2, u.offset, u.length)
            .finish();
          bgMode = 'cube';
        } else if (frame.backgroundTextureId !== undefined) {
          const u = res.writeUniform(frame.backgroundUboBytes);
          bgSet = res
            .beginBindingSet()
            .bindTexture(0, frame.backgroundTextureId)
            .bindSampler(1, frame.postSampler)
            .bindUniformSlice(2, u.offset, u.length)
            .finish();
          bgMode = '2d';
        }
      } else if (topology.hasSkybox) {
        const slice = res.writeUniform(frame.skyboxUboBytes);
        bgSet = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
        bgMode = 'skybox';
      }
      opaqueCmds.prepare?.(frame, res);
      transpCmds?.prepare?.(frame, res);
    },
    encode(pass, frame, res) {
      if (bgSet !== 0) {
        applyPassViewportScissor(pass, frame);
        if (bgMode === 'cube') {
          pass.drawFullscreen(frame.shaders.envBackgroundCube, bgSet as BindingSetId);
        } else if (bgMode === '2d') {
          pass.drawFullscreen(frame.shaders.envBackground, bgSet as BindingSetId);
        } else if (bgMode === 'skybox') {
          pass.drawFullscreen(frame.shaders.skybox, bgSet as BindingSetId);
        }
      }
      opaqueCmds.encode(pass, frame, res);
      transpCmds?.encode(pass, frame, res);
    },
  });
}

function collectOpaqueSceneReads(
  shadowDepth: KernelGraphTextureHandle | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
  lightFunctionAtlas: KernelGraphTextureHandle | undefined,
  forwardHzb: KernelGraphTextureHandle | undefined,
  ssrHistoryRead: KernelGraphTextureHandle | undefined,
  forwardSsaoMask: KernelGraphTextureHandle | undefined,
): KernelGraphTextureHandle[] {
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (contactMask !== undefined) reads.push(contactMask);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  if (forwardHzb !== undefined) reads.push(forwardHzb);
  if (ssrHistoryRead !== undefined) reads.push(ssrHistoryRead);
  if (forwardSsaoMask !== undefined) reads.push(forwardSsaoMask);
  return reads;
}

function buildOpaqueColorAttachments(
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  hasImportedColor: boolean,
  loadOpForIndex: (idx: number) => KernelGraphLoadOp<KernelStandardPipelineFrame>,
): readonly KernelGraphColorAttachment<KernelStandardPipelineFrame>[] {
  return colorTargets.map((target, idx) => {
    const resolveTarget = resolveTargets?.[idx];
    return {
      target,
      ...(resolveTarget !== undefined ? { resolveTarget } : {}),
      ...(hasImportedColor
        ? {
            arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
            mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
          }
        : {}),
      loadOp: loadOpForIndex(idx),
      storeOp: resolveTarget !== undefined ? 'auto' : 'store',
      clearColor: (frame) => frame.clearColor,
    };
  });
}

function addOpaqueTwoPhaseLatePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  mainDepth: KernelGraphTextureHandle,
  reads: readonly KernelGraphTextureHandle[],
  drawCmds: Pick<KernelGraphRasterPassDesc<KernelStandardPipelineFrame>, 'prepare' | 'encode'>,
  hasImportedColor: boolean,
  depthHasStencil: boolean,
  compositeOnly: boolean,
): Result<void, KernelError> {
  const hzbRes = builder.addComputePass('standard-opaque-hzb-cull', {
    ...(compositeOnly ? { when: () => false } : {}),
    textureReads: [builder.view(mainDepth, { aspect: 'depth-only' })],
    encode() {
      // Real GPU early-depth HZB pyramid + late occlusion cull is encoded in WgpuKernelExecutor
      // at this compute pass boundary between standard-forward-opaque (early) and late.
    },
  });
  if (!hzbRes.ok) return hzbRes;

  return builder.addRasterPass('standard-forward-opaque-late', {
    ...(compositeOnly ? { when: () => false } : {}),
    reads,
    colorAttachments: buildOpaqueColorAttachments(
      colorTargets,
      resolveTargets,
      hasImportedColor,
      () => 'load',
    ),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    ...drawCmds,
  });
}

export interface AddOpaqueScenePassExtraOptions {
  /** A seeded color list may reject rows only when this graph retests them on current depth. */
  readonly seededRetest?: boolean;
  readonly passName?: string | undefined;
  readonly spotShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly explicitQueueRange?: readonly [number, number] | undefined;
  readonly forceLoadColor?: boolean | undefined;
  readonly forceLoadDepth?: boolean | undefined;
  readonly fogSplitFilter?: OpaqueFogSplitFilter | undefined;
}

function resolveOpaquePassDepthAndColorOps(
  retest: boolean,
  hasPrepopulatedDepth: boolean,
  hasImportedDepth: boolean,
  isMsaa: boolean,
  hasBackgroundPass: boolean,
  directImportedColor: boolean,
  extra: AddOpaqueScenePassExtraOptions | undefined,
): {
  readonly depthLoadOp: GPULoadOp | ((frame: KernelStandardPipelineFrame) => GPULoadOp);
  readonly stencilLoadOp: GPULoadOp;
  readonly colorLoadOpForIndex: (idx: number) => KernelGraphLoadOp<KernelStandardPipelineFrame>;
} {
  const forceDepthLoad = retest || hasPrepopulatedDepth || extra?.forceLoadDepth === true;
  const depthLoadOp: GPULoadOp | ((frame: KernelStandardPipelineFrame) => GPULoadOp) =
    forceDepthLoad ? 'load' : hasImportedDepth && !isMsaa ? (frame) => frame.clearDepthOp : 'clear';
  const forceColorLoad = retest || extra?.forceLoadColor === true;
  const colorLoadOpForIndex = (idx: number): KernelGraphLoadOp<KernelStandardPipelineFrame> => {
    if (forceColorLoad) return 'load';
    if (hasBackgroundPass && idx === 0) return 'load';
    return directImportedColor ? (frame) => frame.clearColorOp : 'clear';
  };
  return {
    depthLoadOp,
    stencilLoadOp: forceDepthLoad ? 'load' : 'clear',
    colorLoadOpForIndex,
  };
}

export function addOpaqueScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  _keepMsaaStore: boolean,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasBackgroundPass: boolean,
  hasImportedColor: boolean,
  hasImportedDepth: boolean,
  isMsaa: boolean,
  hasStencil = false,
  contactMask?: KernelGraphTextureHandle,
  lightFunctionAtlas?: KernelGraphTextureHandle,
  hasPrepopulatedDepth = false,
  forwardHzb?: KernelGraphTextureHandle,
  ssrHistoryRead?: KernelGraphTextureHandle,
  forwardSsaoMask?: KernelGraphTextureHandle,
  twoPhaseHzb = false,
  // The occlusion retest: the same attachments loaded, drawing what a second test uncovered.
  retest = false,
  compositeOnly = false,
  extra?: AddOpaqueScenePassExtraOptions,
): Result<void, KernelError> {
  const directImportedColor = hasImportedColor && !isMsaa;
  const depthHasStencil = hasStencil || depthFormatHasStencil(mainDepth.format);
  const reads = collectOpaqueSceneReads(
    shadowDepth,
    contactMask,
    lightFunctionAtlas,
    forwardHzb,
    ssrHistoryRead,
    forwardSsaoMask,
  );
  if (extra?.spotShadowDepth !== undefined) reads.push(extra.spotShadowDepth);
  if (extra?.pointShadowDepth !== undefined) reads.push(extra.pointShadowDepth);
  const drawCmds = sceneDrawCommands(
    false,
    shadowDepth,
    undefined,
    undefined,
    contactMask,
    extra?.explicitQueueRange,
    forwardHzb,
    ssrHistoryRead,
    forwardSsaoMask,
    extra?.spotShadowDepth,
    extra?.fogSplitFilter,
    undefined,
    undefined,
    extra?.seededRetest,
  );
  const { depthLoadOp, stencilLoadOp, colorLoadOpForIndex } = resolveOpaquePassDepthAndColorOps(
    retest,
    hasPrepopulatedDepth,
    hasImportedDepth,
    isMsaa,
    hasBackgroundPass,
    directImportedColor,
    extra,
  );
  const passName =
    extra?.passName ?? (retest ? 'standard-forward-opaque-retest' : 'standard-forward-opaque');
  const earlyRes = builder.addRasterPass(passName, {
    ...(retest
      ? { when: (frame) => !frame.compositeOnly && frame.occlusionIndirect?.() === true }
      : compositeOnly
        ? { when: () => false }
        : {}),
    reads,
    colorAttachments: buildOpaqueColorAttachments(
      colorTargets,
      resolveTargets,
      hasImportedColor,
      colorLoadOpForIndex,
    ),
    depthAttachment: {
      target: mainDepth,
      loadOp: depthLoadOp,
      storeOp: 'store',
      clearDepth: 0.0,
      ...(depthHasStencil
        ? {
            stencilLoadOp,
            stencilStoreOp: 'store' as const,
            clearStencil: 0,
          }
        : {}),
    },
    ...(retest
      ? {
          encode(pass, frame) {
            applyPassViewportScissor(pass, frame);
            if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
            pass.drawOcclusionRetest();
          },
        }
      : drawCmds),
  });
  if (!earlyRes.ok || !twoPhaseHzb || retest) return earlyRes;

  return addOpaqueTwoPhaseLatePass(
    builder,
    colorTargets,
    resolveTargets,
    mainDepth,
    reads,
    drawCmds,
    hasImportedColor,
    depthHasStencil,
    compositeOnly,
  );
}

export interface TransparentDynamicGiExtras {
  readonly hzb?: KernelGraphTextureHandle | undefined;
  readonly ssrBackdrop?: KernelGraphTextureHandle | undefined;
  readonly fallbackHzb?: KernelGraphTextureHandle | undefined;
  readonly fallbackSsrBackdrop?: KernelGraphTextureHandle | undefined;
  readonly isFrontLayerActive?: (() => boolean) | undefined;
  readonly useInlineSsrFallback?: (() => boolean) | undefined;
  readonly translucencyGi?: KernelGraphTextureHandle | undefined;
  readonly volumetricFog3d?: KernelGraphTextureHandle | undefined;
}

function appendUniqueTextureRead(
  reads: KernelGraphTextureHandle[],
  tex: KernelGraphTextureHandle | undefined,
): void {
  if (tex !== undefined && !reads.includes(tex)) reads.push(tex);
}

export function addTransparentScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  _keepMsaaStore: boolean,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasImportedColor: boolean,
  _isMsaa: boolean,
  hasStencil = false,
  passName = 'standard-forward-transparent',
  backdropTex?: KernelGraphTextureHandle,
  bucketRange?: (frame: KernelStandardPipelineFrame) => readonly [number, number] | undefined,
  when?: (frame: KernelStandardPipelineFrame) => boolean,
  contactMask?: KernelGraphTextureHandle,
  opaqueDepthSnapshot?: KernelGraphTextureHandle,
  opaqueColorSnapshot?: KernelGraphTextureHandle,
  explicitQueueRange?: readonly [number, number],
  compositeOnly = false,
  spotShadowDepth?: KernelGraphTextureHandle,
  pointShadowDepth?: KernelGraphTextureHandle,
  transmissionStage?: TransmissionSceneStage,
  dynamicGiExtras?: TransparentDynamicGiExtras,
): Result<void, KernelError> {
  const depthHasStencil = hasStencil || depthFormatHasStencil(mainDepth.format);
  const reads: KernelGraphTextureHandle[] = [];
  appendUniqueTextureRead(reads, shadowDepth);
  appendUniqueTextureRead(reads, spotShadowDepth);
  appendUniqueTextureRead(reads, pointShadowDepth);
  appendUniqueTextureRead(reads, backdropTex ?? contactMask);
  appendUniqueTextureRead(reads, opaqueDepthSnapshot);
  appendUniqueTextureRead(reads, opaqueColorSnapshot);
  appendUniqueTextureRead(reads, dynamicGiExtras?.hzb);
  appendUniqueTextureRead(reads, dynamicGiExtras?.ssrBackdrop);
  appendUniqueTextureRead(reads, dynamicGiExtras?.fallbackHzb);
  appendUniqueTextureRead(reads, dynamicGiExtras?.fallbackSsrBackdrop);
  appendUniqueTextureRead(reads, dynamicGiExtras?.translucencyGi);
  appendUniqueTextureRead(reads, dynamicGiExtras?.volumetricFog3d);
  return builder.addRasterPass(passName, {
    reads,
    ...(compositeOnly
      ? { when: () => false }
      : when !== undefined
        ? { when: (frame) => !frame.compositeOnly && when(frame) }
        : {}),
    colorAttachments: colorTargets.map((target, idx) => {
      const resolveTarget = resolveTargets?.[idx];
      return {
        target,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        ...(hasImportedColor
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'load',
        storeOp: resolveTarget !== undefined ? 'auto' : 'store',
      };
    }),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    ...sceneDrawCommands(
      true,
      shadowDepth,
      backdropTex,
      bucketRange,
      undefined,
      explicitQueueRange,
      dynamicGiExtras?.hzb,
      dynamicGiExtras?.ssrBackdrop,
      dynamicGiExtras?.translucencyGi,
      spotShadowDepth,
      'all',
      transmissionStage,
      dynamicGiExtras?.volumetricFog3d,
      false,
      dynamicGiExtras?.isFrontLayerActive === undefined
        ? undefined
        : {
            hzb: dynamicGiExtras.fallbackHzb,
            ssrBackdrop: dynamicGiExtras.fallbackSsrBackdrop,
            isFrontLayerActive: dynamicGiExtras.isFrontLayerActive,
            useInlineSsrFallback: dynamicGiExtras.useInlineSsrFallback,
          },
    ),
  });
}

export {
  addGBufferPass,
  addTransmissionScenePasses,
} from './standard-transmission-gbuffer-passes.js';
