// Internal pass-builder helpers for Standard 3D PBR RenderPipeline.
// Holds shadow/sky/depth/forward/opaque/transparent/transmission/bloom/tonemap/FXAA/overlay
// pass builders and draw encoders shared with standard-graph.ts.

import {
  COLOR_DOMAIN_LINEAR_HDR,
  DRAW_FLAG_DYNAMIC_ONLY,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_OCCLUSION_CANDIDATES,
  DRAW_FLAG_OCCLUSION_INDIRECT,
  DRAW_FLAG_SHADOW_CASTER_ONLY,
  DRAW_FLAG_STATIC_ONLY,
  SORT_BACK_TO_FRONT,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from '../command-stream.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { createPipelineTargets } from '../graph/builder.js';
import type {
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, CullId, ShaderProgramId } from '../handles.js';
import {
  PASS_TAG_DEPTH_PREPASS,
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  PASS_TAG_SHADOW_DEPTH,
} from '../pso-key.js';
import {
  computePointShadowBounds,
  computeSpotShadowBounds,
  FORWARD_DIRECTIONAL_SHADOW_PASS,
} from './forward-screen-shadow.js';
import type { LensFlareConsumerKind, TonemapAutoExposureBinding } from './lens-post.js';
import { kernelMat4Multiply, resolveRenderScaledExtent } from './math.js';
import { MAX_SHADOW_SLOTS } from './standard-renderer-resources.js';
import type {
  KernelStandardCustomDraw,
  KernelStandardCustomShadowDraw,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from './types.js';

export interface KernelStandardGraphTopology {
  readonly hdrFormat: GPUTextureFormat;
  readonly outputFormat: GPUTextureFormat;
  readonly headless: boolean;
  readonly hasExternalOutputTarget?: boolean | undefined;
  readonly directTargetOutput?: boolean | undefined;
  readonly directOutputMergedPass?: boolean | undefined;
  readonly outputColorFormats?: readonly GPUTextureFormat[] | undefined;
  readonly hasExternalDepthTarget?: boolean | undefined;
  readonly hasBackgroundTexture?: boolean | undefined;
  readonly hasStencil?: boolean | undefined;
  readonly supportsDepth32FloatStencil8?: boolean | undefined;
  readonly hasTransmission?: boolean | undefined;
  readonly hasContactShadow?: boolean | undefined;
  readonly hasOpaqueDepthSnapshot?: boolean | undefined;
  readonly hasOpaqueColorSnapshot?: boolean | undefined;
  readonly hasLabeledSceneDepth?: boolean | undefined;
  readonly hasSingleLayerMedium?: boolean | undefined;
  /** When true, camera is underwater: transparents run before `before-medium` (Water SLW) so submerged transparents enter the water refraction backdrop. */
  readonly waterUnderwater?: boolean | undefined;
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
  readonly deferredPath?: boolean | undefined;
  readonly deferredAo?: boolean | undefined;
  readonly deferredGtao?: boolean | undefined;
  readonly deferredGtaoSpatialFilter?: boolean | undefined;
  readonly deferredGtaoTemporalFilter?: boolean | undefined;
  readonly deferredGtaoDownsample?: boolean | undefined;
  readonly deferredGtaoUseNormals?: boolean | undefined;
  readonly deferredGtaoCompute?: boolean | undefined;
  readonly deferredSsr?: boolean | undefined;
  readonly forwardPrepassDepth?: boolean | undefined;
  readonly forwardInlineSsr?: boolean | undefined;
  readonly forwardFullDepthSsao?: boolean | undefined;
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
      }
    | undefined;
  readonly hasWaterSlw?: boolean | undefined;
  readonly hasUnderwaterPostProcess?: boolean | undefined;
  readonly forwardPositionOnlyDepth?: boolean | undefined;
  readonly renderScale?: number | undefined;
  readonly bloomEnabled: boolean;
  readonly bloomPrefilter?: boolean | undefined;
  readonly bloomFormat?: GPUTextureFormat | undefined;
  readonly fxaaEnabled: boolean;
  readonly hasChromaticAberration?: boolean | undefined;
  readonly hasLensEffectsOutput?: boolean | undefined;
  readonly hasBarrelDistortion?: boolean | undefined;
  readonly hasLensFlare?: boolean | undefined;
  readonly lensFlareConsumerKind?: LensFlareConsumerKind | undefined;
  readonly lensFlarePortable?: boolean | undefined;
  readonly hasMotionBlur?: boolean | undefined;
  readonly surfaceWidth?: number | undefined;
  readonly surfaceHeight?: number | undefined;
  readonly hasDebugLines: boolean;
  readonly hasUiOverlay: boolean;
  readonly hasReadback: boolean;
  readonly hasHdrReadback?: boolean | undefined;
  readonly hasLdrReadback?: boolean | undefined;
  readonly snapshotCopyCount?: number | undefined;
  readonly extraReadbackFormats?: readonly GPUTextureFormat[] | undefined;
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
  readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
  readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
  readonly contactDepth: KernelGraphTextureHandle | undefined;
  readonly contactMask: KernelGraphTextureHandle | undefined;
  readonly forwardPrepassDepth: KernelGraphTextureHandle | undefined;
  readonly forwardHzb: KernelGraphTextureHandle | undefined;
  readonly forwardSsaoMask: KernelGraphTextureHandle | undefined;
  readonly ssrHistoryRead: KernelGraphTextureHandle | undefined;
  readonly ssrHistoryWrite: KernelGraphTextureHandle | undefined;
  readonly forwardShadowMask: KernelGraphTextureHandle | undefined;
  readonly ldrColor: KernelGraphTextureHandle | undefined;
  readonly gbuffer: StandardGBufferTargets | undefined;
  readonly deferredGbuffer: DeferredGBufferTargets | undefined;
  readonly outputTarget: KernelGraphTextureHandle;
  readonly directUsesTransientSceneColor: boolean;
  readonly targets: ReturnType<typeof createPipelineTargets>;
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

const FALLBACK_UBO_FLOATS = 44; // 176 bytes = 1 mat4 + 7 vec4

function packFallbackMaterialFlags(draw: KernelUniformFallbackDraw): number {
  let flags = 0;
  if (draw.doubleSided === true) flags |= 1;
  if (draw.masked === true) flags |= 2;
  if (draw.normalTexId !== undefined) flags |= 4;
  if (draw.unlit === true) flags |= 8;
  if (draw.flipYBaseColor === true) flags |= 16;
  if (draw.vertexColors === true) flags |= 32;
  if (draw.fog === false) flags |= 64;
  if (draw.additive === true) flags |= 8192;
  if (draw.hasAlphaTexture === true) {
    flags |= 32768;
    flags |= ((draw.alphaTextureChannel ?? 3) & 3) << 16;
  }
  return flags;
}

function packFallbackUvTransform(out: Float32Array, draw: KernelUniformFallbackDraw): void {
  const uv = draw.uvTransform;
  if (uv !== undefined) {
    out[32] = uv[0];
    out[33] = uv[1];
    out[34] = uv[2];
    out[35] = uv[3];
    out[36] = uv[4];
    out[37] = uv[5];
    return;
  }
  out[32] = 1;
  out[33] = 0;
  out[34] = 0;
  out[35] = 1;
  out[36] = 0;
  out[37] = 0;
}

function packUniformDrawScratch(
  out: Float32Array,
  draw: KernelUniformFallbackDraw,
  skinSlot: number,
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
  out[23] = draw.occlusionStrength ?? 1.0;
  out[24] = draw.roughness;
  out[25] = draw.metallic;
  out[26] = draw.alphaCutoff ?? 0.5;
  out[27] = packFallbackMaterialFlags(draw);
  out[28] = draw.normalScale ?? 1.0;
  out[29] = draw.normalScaleY ?? draw.normalScale ?? 1.0;
  out[30] = draw.envMapIntensity ?? 1.0;
  out[31] = draw.receiveShadow === false ? 0.0 : 1.0;
  packFallbackUvTransform(out, draw);
  out[38] = skinSlot;
  out[39] = draw.skinInLocalSpace === true ? 1 : 0;
  const u32 = new Uint32Array(out.buffer, out.byteOffset + 40 * 4, 4);
  u32[0] = draw.lightingChannels === undefined ? 0xffff_ffff : draw.lightingChannels >>> 0;
  const specInt =
    draw.specularIntensity !== undefined && Number.isFinite(draw.specularIntensity)
      ? Math.max(0, Math.min(4, draw.specularIntensity))
      : 1.0;
  u32[1] = Math.round(specInt * 1000);
  u32[2] = 0;
  u32[3] = 0;
}

function fallbackDrawRenderStateBits(draw: KernelUniformFallbackDraw): number {
  const depthWrite = (draw.depthWrite !== undefined ? draw.depthWrite : !draw.transparent) ? 1 : 0;
  // Reverse-Z scene depth (cleared to 0.0): use 'greater-equal' (code 1) unless depthTest is disabled ('always', code 3).
  const depthCompare = draw.depthTest === false ? 3 << 1 : 1 << 1;
  const cull =
    draw.cullMode === 'none' || draw.doubleSided === true
      ? 0
      : draw.cullMode === 'front'
        ? 2 << 3
        : 1 << 3;
  const blend = draw.additive === true ? 1 << 6 : draw.transparent ? 1 << 5 : 0;
  return depthWrite | depthCompare | cull | blend;
}

function selectFallbackShader(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
): ShaderProgramId {
  if (draw.depthBiasShaderId !== undefined && draw.depthBiasShaderId !== 0) {
    return draw.depthBiasShaderId;
  }
  if (draw.primitiveTopology === 'line-list') return frame.shaders.uniformPbrLineList;
  if (draw.primitiveTopology === 'line-strip') return frame.shaders.uniformPbrLineStrip;
  if (draw.primitiveTopology === 'point-list') return frame.shaders.uniformPbrPoints;
  return draw.skinned === true
    ? frame.shaders.uniformPbrOpaqueSkinned
    : frame.shaders.uniformPbrOpaque;
}

const SHADOW_DRAW_UBO_FLOATS = 20;

function prepareCustomShadowDraws(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
  outBindings: BindingSetId[],
): void {
  outBindings.length = 0;
  const draws = frame.customShadowDraws;
  if (draws.length === 0) return;
  const slotCount = Math.max(1, Math.min(MAX_SHADOW_SLOTS, frame.cascadeCount));
  for (let c = 0; c < slotCount; c++) {
    const vp = frame.cascadeVps[c];
    if (vp === undefined) continue;
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i] as KernelStandardCustomShadowDraw;
      kernelMat4Multiply(vp, draw.worldMatrix, scratchF32);
      const p = draw.params;
      scratchF32[16] = p !== undefined ? p[0] : 0;
      scratchF32[17] = p !== undefined ? p[1] : 0;
      scratchF32[18] = p !== undefined ? p[2] : 0;
      scratchF32[19] = p !== undefined ? p[3] : 0;
      const slice = res.writeUniform(scratchBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      const textures = draw.textures;
      if (textures !== undefined) {
        for (let t = 0; t < textures.length; t++) {
          const tex = textures[t] as NonNullable<
            KernelStandardCustomShadowDraw['textures']
          >[number];
          b.bindTexture(tex.slot, tex.textureId);
          if (tex.samplerSlot !== undefined && tex.samplerId !== undefined) {
            b.bindSampler(tex.samplerSlot, tex.samplerId);
          }
        }
      }
      outBindings.push(b.finish());
    }
  }
}

function encodeCustomShadowDraws(
  pass: KernelGraphRasterEncoder,
  draws: readonly KernelStandardCustomShadowDraw[],
  bindings: readonly BindingSetId[],
  cascadeIndex: number,
): void {
  const count = draws.length;
  if (count === 0) return;
  const base = cascadeIndex * count;
  for (let i = 0; i < count; i++) {
    const draw = draws[i] as KernelStandardCustomShadowDraw;
    pass.setShaderPipeline(draw.shader, 0, 1, 1);
    const bg = bindings[base + i];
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

const FALLBACK_DEPTH_UBO_FLOATS = 36;

interface PreparedFallbackDepthBatch {
  readonly draw: KernelUniformFallbackDraw;
  readonly binding: BindingSetId;
  readonly instanceCount: number;
  readonly instanced: boolean;
}

function isFallbackDepthInstancingEligible(draw: KernelUniformFallbackDraw): boolean {
  return (
    draw.skinned !== true &&
    (draw.primitiveTopology === undefined || draw.primitiveTopology === 'triangle-list')
  );
}

function canBatchFallbackDepthDraws(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.meshId === b.meshId &&
    a.indexCount === b.indexCount &&
    a.vertexCount === b.vertexCount &&
    a.isUint32Index === b.isUint32Index &&
    a.firstIndex === b.firstIndex &&
    a.baseVertex === b.baseVertex &&
    a.firstVertex === b.firstVertex &&
    a.doubleSided === b.doubleSided &&
    a.cullMode === b.cullMode
  );
}

function prepareFallbackDepthDraws(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  vp: Float32Array | undefined,
  shadowCasterOnly: boolean,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
  outBatches: PreparedFallbackDepthBatch[],
  instancedShaderAvailable: boolean,
  pageScratchRef: { f32?: Float32Array; bytes?: Uint8Array },
): void {
  outBatches.length = 0;
  if (frame.supportsScene4Bgl || vp === undefined) return;
  const skinOffsets = frame.fallbackSkinOffsets;
  let casterWorldTexel = 0;
  let casterDepthSpan = 0;
  if (shadowCasterOnly) {
    const isOrtho =
      Math.abs(vp[3] ?? 0) < 1e-5 &&
      Math.abs(vp[7] ?? 0) < 1e-5 &&
      Math.abs(vp[11] ?? 0) < 1e-5 &&
      Math.abs((vp[15] ?? 0) - 1) < 1e-3;
    if (isOrtho) {
      const sx = Math.hypot(vp[0] ?? 0, vp[4] ?? 0, vp[8] ?? 0);
      const sz = Math.hypot(vp[2] ?? 0, vp[6] ?? 0, vp[10] ?? 0);
      const tileDim = Math.max(1, frame.shadowTileDim);
      casterWorldTexel = sx > 1e-6 ? 2 / sx / tileDim : 0;
      casterDepthSpan = sz > 1e-6 ? 1 / sz : 0;
    }
  }
  const skipFallbackDepthDraw = (candidate: KernelUniformFallbackDraw): boolean => {
    if (candidate.transparent || candidate.depthWrite === false) return true;
    if (shadowCasterOnly && candidate.castShadow === false) return true;
    const cutoff = candidate.alphaCutoff ?? 0;
    if (
      (candidate.masked === true || cutoff > 0) &&
      candidate.baseColorTexId === undefined &&
      candidate.baseColor[3] * (candidate.tint?.[3] ?? 1) < (cutoff > 0 ? cutoff : 0.5)
    ) {
      return true;
    }
    return false;
  };
  const draws = frame.fallbackDraws;
  const total = draws.length;
  let di = 0;
  while (di < total) {
    const draw = draws[di] as KernelUniformFallbackDraw;
    if (skipFallbackDepthDraw(draw)) {
      di += 1;
      continue;
    }
    if (instancedShaderAvailable && isFallbackDepthInstancingEligible(draw)) {
      const slice: KernelUniformFallbackDraw[] = [];
      let cursor = di;
      while (slice.length < FALLBACK_INSTANCE_PAGE_SIZE && cursor < total) {
        const candidate = draws[cursor] as KernelUniformFallbackDraw;
        if (skipFallbackDepthDraw(candidate)) {
          cursor += 1;
          continue;
        }
        if (!isFallbackDepthInstancingEligible(candidate)) break;
        slice.push(candidate);
        cursor += 1;
      }
      if (slice.length > 1) {
        const groups: KernelUniformFallbackDraw[][] = [];
        for (let si = 0; si < slice.length; si++) {
          const item = slice[si] as KernelUniformFallbackDraw;
          let placed = false;
          for (let gi = 0; gi < groups.length; gi++) {
            const g = groups[gi] as KernelUniformFallbackDraw[];
            if (canBatchFallbackDepthDraws(g[0] as KernelUniformFallbackDraw, item)) {
              g.push(item);
              placed = true;
              break;
            }
          }
          if (!placed) groups.push([item]);
        }
        for (let gi = 0; gi < groups.length; gi++) {
          const group = groups[gi] as KernelUniformFallbackDraw[];
          const rep = group[0] as KernelUniformFallbackDraw;
          scratchF32.set(rep.worldMatrix, 0);
          scratchF32.set(vp, 16);
          scratchF32[32] = 0;
          scratchF32[33] = 0;
          scratchF32[34] = casterWorldTexel;
          scratchF32[35] = casterDepthSpan;
          const u = res.writeUniform(scratchBytes);
          const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
          if (group.length > 1) {
            pageScratchRef.f32 ??= new Float32Array(FALLBACK_INSTANCE_PAGE_SIZE * 16);
            pageScratchRef.bytes ??= new Uint8Array(pageScratchRef.f32.buffer);
            for (let mi = 0; mi < group.length; mi++) {
              pageScratchRef.f32.set((group[mi] as KernelUniformFallbackDraw).worldMatrix, mi * 16);
            }
            const pageSlice = res.writeUniform(pageScratchRef.bytes);
            b.bindUniformSlice(1, pageSlice.offset, pageSlice.length);
            outBatches.push({
              draw: rep,
              binding: b.finish(),
              instanceCount: group.length,
              instanced: true,
            });
          } else {
            outBatches.push({
              draw: rep,
              binding: b.finish(),
              instanceCount: 1,
              instanced: false,
            });
          }
        }
        di = cursor;
        continue;
      }
    }
    scratchF32.set(draw.worldMatrix, 0);
    scratchF32.set(vp, 16);
    scratchF32[32] = draw.skinned === true ? (skinOffsets[di] ?? 0) : 0;
    scratchF32[33] = draw.skinInLocalSpace === true ? 1 : 0;
    scratchF32[34] = casterWorldTexel;
    scratchF32[35] = casterDepthSpan;
    const u = res.writeUniform(scratchBytes);
    const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
    if (draw.skinned === true && frame.fallbackSkinTexId !== undefined) {
      b.bindDynamicTexture(1, frame.fallbackSkinTexId);
    }
    outBatches.push({ draw, binding: b.finish(), instanceCount: 1, instanced: false });
    di += 1;
  }
}

function encodeFallbackDepthDraws(
  pass: KernelGraphRasterEncoder,
  batches: readonly PreparedFallbackDepthBatch[],
  staticShader: ShaderProgramId,
  instancedShader: ShaderProgramId,
  skinnedShader: ShaderProgramId,
): void {
  let activeShader: ShaderProgramId | undefined;
  let activeStateBits = -1;
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i] as PreparedFallbackDepthBatch;
    const draw = batch.draw;
    const shader = batch.instanced
      ? instancedShader
      : draw.skinned === true
        ? skinnedShader
        : staticShader;
    const cull =
      draw.cullMode === 'none' || draw.doubleSided === true
        ? 0
        : draw.cullMode === 'front'
          ? 2 << 3
          : 1 << 3;
    const stateBits = 1 | cull;
    if (activeShader !== shader || activeStateBits !== stateBits) {
      pass.setShaderPipeline(shader, stateBits, 1, draw.skinned === true ? 2 : 1);
      activeShader = shader;
      activeStateBits = stateBits;
    }
    pass.setBindGroup(0, batch.binding);
    pass.setVertexBuffer(0, draw.meshId);
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, batch.instanceCount, draw.firstIndex, draw.baseVertex, 0);
    } else {
      pass.draw(draw.vertexCount, batch.instanceCount, draw.firstVertex, 0);
    }
  }
}

export function addPrimaryShadowTileExtractPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  shadowDepth: KernelGraphTextureHandle,
  primaryShadowDepth: KernelGraphTextureHandle,
  primaryShadowDummy: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const depthView = builder.view(shadowDepth, { aspect: 'depth-only' });
  let bg: BindingSetId | undefined;
  return builder.addRasterPass('standard-primary-shadow-extract', {
    when: (frame) =>
      frame.renderShadowPass &&
      frame.cachedPrimaryShadowTextureId !== undefined &&
      frame.cachedPrimaryShadowDummyTextureId !== undefined &&
      ((frame.shadowDirtySlotMask ?? 1) & 1) !== 0,
    reads: [depthView],
    colorAttachments: [
      {
        target: primaryShadowDummy,
        loadOp: 'clear',
        storeOp: 'discard',
        clearColor: [0, 0, 0, 0],
      },
    ],
    depthAttachment: {
      target: primaryShadowDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 1.0,
    },
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.shadowTileExtract, bg as BindingSetId);
    },
  });
}

const SKINNED_OPAQUE_QUEUE_MIN = 2451;
const SKINNED_OPAQUE_QUEUE_MAX = 2490;

function isSkinnedOpaqueQueue(queue: number): boolean {
  return queue >= SKINNED_OPAQUE_QUEUE_MIN && queue <= SKINNED_OPAQUE_QUEUE_MAX;
}

/**
 * Emits contiguous `[qMin, qMax]` sub-ranges of `[rangeMin, rangeMax]` excluding any queue
 * present in `customQueues` for which `shouldExclude(entry)` returns true (zero allocations).
 */
function forEachUnexcludedQueueRange(
  rangeMin: number,
  rangeMax: number,
  customQueues: KernelStandardPipelineFrame['customShadowQueues'],
  shouldExclude: (entry: KernelStandardPipelineFrame['customShadowQueues'][number]) => boolean,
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

function encodeShadowSlotDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  c: number,
  uOff: number,
  uLen: number,
  extraDrawFlags: number,
  customShadowBgs: readonly BindingSetId[],
  includeCustomAndSkinned: boolean,
): void {
  const cullId = (frame.shadowCullIds[c] ?? c + 1) as CullId;
  const opaqueShadowShader =
    frame.hasShadowClipping || frame.hasAlphaHash
      ? frame.shaders.shadowMasked
      : frame.shaders.shadow;
  const baseFlags = DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY | extraDrawFlags;
  pass.drawRenderers({
    cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: baseFlags,
    queueMin: 0,
    queueMax: 2349,
    viewUniformOffset: uOff,
    viewUniformLength: uLen,
    overrideShader: opaqueShadowShader,
    passAttachmentId: 1,
  });
  pass.drawRenderers({
    cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: baseFlags,
    queueMin: 2450,
    queueMax: 2450,
    viewUniformOffset: uOff,
    viewUniformLength: uLen,
    overrideShader: frame.shaders.shadowMasked,
    passAttachmentId: 1,
  });
  pass.drawRenderers({
    cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: baseFlags,
    queueMin: 3000,
    queueMax: 3899,
    viewUniformOffset: uOff,
    viewUniformLength: uLen,
    overrideShader: frame.shaders.shadowMasked,
    passAttachmentId: 1,
  });
  for (let q = 0; q < frame.customShadowQueues.length; q++) {
    const entry = frame.customShadowQueues[q];
    if (entry === undefined) continue;
    if (!includeCustomAndSkinned && isSkinnedOpaqueQueue(entry.queue)) continue;
    pass.drawRenderers({
      cullId,
      passTag: PASS_TAG_SHADOW_DEPTH,
      sortMode: SORT_MATERIAL_PSO,
      drawFlags: baseFlags,
      queueMin: entry.queue,
      queueMax: entry.queue,
      viewUniformOffset: uOff,
      viewUniformLength: uLen,
      overrideShader: entry.shaderId,
      passAttachmentId: 1,
    });
  }
  pass.drawRenderers({
    cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: baseFlags,
    queueMin: 5050,
    queueMax: 5050,
    viewUniformOffset: uOff,
    viewUniformLength: uLen,
    overrideShader: opaqueShadowShader,
    passAttachmentId: 1,
  });
  if (includeCustomAndSkinned) {
    if (frame.skinnedObjectCount > 0) {
      forEachUnexcludedQueueRange(
        SKINNED_OPAQUE_QUEUE_MIN,
        SKINNED_OPAQUE_QUEUE_MAX,
        frame.customShadowQueues,
        () => true,
        (qMin, qMax) => {
          pass.drawRenderers({
            cullId,
            passTag: PASS_TAG_SHADOW_DEPTH,
            sortMode: SORT_MATERIAL_PSO,
            drawFlags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY,
            queueMin: qMin,
            queueMax: qMax,
            viewUniformOffset: uOff,
            viewUniformLength: uLen,
            overrideShader: frame.shaders.skinnedShadow,
            passAttachmentId: 1,
          });
        },
      );
    }
    encodeCustomShadowDraws(pass, frame.customShadowDraws, customShadowBgs, c);
  }
}

export function addShadowPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  shadowDepth: KernelGraphTextureHandle,
  staticShadowDepth?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const shadowUboF32 = new Float32Array(SHADOW_DRAW_UBO_FLOATS);
  const shadowUboBytes = new Uint8Array(
    shadowUboF32.buffer,
    shadowUboF32.byteOffset,
    shadowUboF32.byteLength,
  );
  const fbDepthF32 = new Float32Array(FALLBACK_DEPTH_UBO_FLOATS);
  const fbDepthBytes = new Uint8Array(fbDepthF32.buffer);
  const fbDepthPageScratch: { f32?: Float32Array; bytes?: Uint8Array } = {};
  const customShadowBgs: BindingSetId[] = [];
  const fbShadowBatchesByCascade: PreparedFallbackDepthBatch[][] = [[], [], [], []];

  if (staticShadowDepth !== undefined) {
    const staticPass = builder.addRasterPass('standard-shadow-static-depth', {
      when: (frame) =>
        frame.supportsScene4Bgl &&
        frame.shadowUseStaticLayer === true &&
        (frame.shadowStaticDirtySlotMask ?? 0) !== 0,
      colorAttachments: [],
      depthAttachment: {
        target: staticShadowDepth,
        loadOp: (frame) => (frame.shadowClearFullStaticAtlas !== false ? 'clear' : 'load'),
        storeOp: 'store',
        clearDepth: 1.0,
      },
      encode(pass, frame, res) {
        const slotCount = Math.max(1, Math.min(MAX_SHADOW_SLOTS, frame.cascadeCount));
        const cols = Math.max(1, frame.shadowAtlasCols);
        const rows = Math.max(1, frame.shadowAtlasRows);
        const isTiled = cols > 1 || rows > 1;
        const tileDim = frame.shadowTileDim;
        const dirtyMask = (frame.shadowStaticDirtySlotMask ?? 0) >>> 0;
        const needsTileClear =
          frame.shadowClearFullStaticAtlas === false &&
          frame.shaders.shadowTileClear !== undefined &&
          frame.shaders.shadowTileClear !== 0;
        for (let c = 0; c < slotCount; c++) {
          if ((dirtyMask & (1 << c)) === 0) continue;
          let uOff = frame.viewUniformOffset;
          let uLen = frame.viewUniformLength;
          const cascadeBytes = frame.cascadeViewUboBytes[c];
          if (cascadeBytes !== undefined) {
            const slice = res.writeUniform(cascadeBytes);
            uOff = slice.offset;
            uLen = slice.length;
          }
          if (isTiled) {
            const tx = (c % cols) * tileDim;
            const ty = Math.floor(c / cols) * tileDim;
            pass.setViewport(tx, ty, tileDim, tileDim, 0, 1);
            pass.setScissor(tx, ty, tileDim, tileDim);
          }
          if (needsTileClear) {
            pass.setShaderPipeline(frame.shaders.shadowTileClear as ShaderProgramId, 0, 1, 0);
            pass.draw(3, 1, 0, 0);
          }
          encodeShadowSlotDraws(pass, frame, c, uOff, uLen, DRAW_FLAG_STATIC_ONLY, [], false);
        }
      },
    });
    if (!staticPass.ok) return staticPass;

    const copyPass = builder.addCopyTexturePass('standard-shadow-static-copy', {
      source: staticShadowDepth,
      destination: shadowDepth,
      width: (frame) => Math.max(1, frame.shadowAtlasCols) * Math.max(1, frame.shadowTileDim),
      height: (frame) => Math.max(1, frame.shadowAtlasRows) * Math.max(1, frame.shadowTileDim),
      when: (frame) =>
        frame.supportsScene4Bgl &&
        frame.shadowUseStaticLayer === true &&
        (frame.shadowDirtySlotMask ?? 0) !== 0,
    });
    if (!copyPass.ok) return copyPass;
  }
  return builder.addRasterPass('standard-shadow-depth', {
    when: (frame) => frame.renderShadowPass,
    colorAttachments: [],
    depthAttachment: {
      target: shadowDepth,
      loadOp: (frame) => {
        if (!frame.supportsScene4Bgl) return 'clear';
        if (staticShadowDepth !== undefined && frame.shadowUseStaticLayer === true) return 'load';
        return frame.shadowClearFullAtlas !== false ? 'clear' : 'load';
      },
      storeOp: 'store',
      clearDepth: 1.0,
    },
    prepare(frame, res) {
      prepareCustomShadowDraws(frame, res, shadowUboF32, shadowUboBytes, customShadowBgs);
      if (!frame.supportsScene4Bgl) {
        const slotCount = Math.max(1, Math.min(4, frame.cascadeCount));
        for (let c = 0; c < slotCount; c++) {
          prepareFallbackDepthDraws(
            frame,
            res,
            frame.cascadeVps[c],
            true,
            fbDepthF32,
            fbDepthBytes,
            fbShadowBatchesByCascade[c] as PreparedFallbackDepthBatch[],
            frame.shaders.fallbackShadowDepthInstanced !== 0,
            fbDepthPageScratch,
          );
        }
      }
    },
    encode(pass, frame, res) {
      if (!frame.supportsScene4Bgl) {
        const slotCount = Math.max(1, Math.min(4, frame.cascadeCount));
        const cols = Math.max(1, frame.shadowAtlasCols);
        const rows = Math.max(1, frame.shadowAtlasRows);
        const isTiled = cols > 1 || rows > 1;
        const tileDim = frame.shadowTileDim;
        for (let c = 0; c < slotCount; c++) {
          if (isTiled) {
            const tx = (c % cols) * tileDim;
            const ty = Math.floor(c / cols) * tileDim;
            pass.setViewport(tx, ty, tileDim, tileDim, 0, 1);
            pass.setScissor(tx, ty, tileDim, tileDim);
          }
          encodeFallbackDepthDraws(
            pass,
            fbShadowBatchesByCascade[c] as readonly PreparedFallbackDepthBatch[],
            frame.shaders.fallbackShadowDepth,
            frame.shaders.fallbackShadowDepthInstanced,
            frame.shaders.fallbackShadowDepthSkinned,
          );
        }
        return;
      }
      const slotCount = Math.max(1, Math.min(MAX_SHADOW_SLOTS, frame.cascadeCount));
      const cols = Math.max(1, frame.shadowAtlasCols);
      const rows = Math.max(1, frame.shadowAtlasRows);
      const isTiled = cols > 1 || rows > 1;
      const tileDim = frame.shadowTileDim;
      const fullMask = slotCount >= 32 ? 0xffff_ffff : ((1 << slotCount) - 1) >>> 0;
      const dirtyMask =
        frame.shadowDirtySlotMask !== undefined ? frame.shadowDirtySlotMask >>> 0 : fullMask;
      const usingStatic = staticShadowDepth !== undefined && frame.shadowUseStaticLayer === true;
      const needsTileClear =
        !usingStatic &&
        frame.shadowClearFullAtlas === false &&
        frame.shaders.shadowTileClear !== undefined &&
        frame.shaders.shadowTileClear !== 0;
      const extraDrawFlags = usingStatic ? DRAW_FLAG_DYNAMIC_ONLY : 0;
      // `standard-shadow-static-copy` copies the full static shadow atlas onto `shadowDepth`,
      // resetting every cascade tile to static-only depth. Rasterize dynamic casters into all
      // active slots whenever the static copy ran so staggered cascades do not lose dynamic shadows.
      const effectiveDynamicMask = usingStatic && dirtyMask !== 0 ? fullMask : dirtyMask;
      for (let c = 0; c < slotCount; c++) {
        if (c < 32 && (effectiveDynamicMask & (1 << c)) === 0) continue;
        let uOff = frame.viewUniformOffset;
        let uLen = frame.viewUniformLength;
        const cascadeBytes = frame.cascadeViewUboBytes[c];
        if (cascadeBytes !== undefined) {
          const slice = res.writeUniform(cascadeBytes);
          uOff = slice.offset;
          uLen = slice.length;
        }
        if (isTiled) {
          const tx = (c % cols) * tileDim;
          const ty = Math.floor(c / cols) * tileDim;
          pass.setViewport(tx, ty, tileDim, tileDim, 0, 1);
          pass.setScissor(tx, ty, tileDim, tileDim);
        }
        if (needsTileClear) {
          pass.setShaderPipeline(frame.shaders.shadowTileClear as ShaderProgramId, 0, 1, 0);
          pass.draw(3, 1, 0, 0);
        }
        encodeShadowSlotDraws(pass, frame, c, uOff, uLen, extraDrawFlags, customShadowBgs, true);
      }
    },
  });
}

export function addSkyboxPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
): Result<void, KernelError> {
  let skyBg = 0;
  return builder.addRasterPass('standard-skybox', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [
      {
        target: hdrColor,
        ...(directOutput
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const slice = res.writeUniform(frame.skyboxUboBytes);
      skyBg = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.skybox, skyBg as BindingSetId);
    },
  });
}

export function addBackgroundTexturePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
): Result<void, KernelError> {
  let bgSet = 0;
  let useCube = false;
  return builder.addRasterPass('standard-bg-texture', {
    when: (frame) =>
      !frame.compositeOnly &&
      (frame.backgroundCubeTextureId !== undefined || frame.backgroundTextureId !== undefined),
    colorAttachments: [
      {
        target: hdrColor,
        ...(directOutput
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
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
      pass.drawFullscreen(
        useCube ? frame.shaders.envBackgroundCube : frame.shaders.envBackground,
        bgSet as BindingSetId,
      );
    },
  });
}

function bindFallbackDrawResources(
  frame: KernelStandardPipelineFrame,
  res: Parameters<
    NonNullable<KernelGraphRasterPassDesc<KernelStandardPipelineFrame>['prepare']>
  >[1],
  draw: KernelUniformFallbackDraw,
  u: { readonly offset: number; readonly length: number },
  sceneSlice: { readonly offset: number; readonly length: number },
  shadowDepth: KernelGraphTextureHandle | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
  instancePageSlice?: { readonly offset: number; readonly length: number } | undefined,
  forwardHzb?: KernelGraphTextureHandle | undefined,
  forwardSsaoMask?: KernelGraphTextureHandle | undefined,
  ssrHistoryRead?: KernelGraphTextureHandle | undefined,
): BindingSetId {
  const whiteTex = frame.defaultWhiteTexture;
  const builder = res
    .beginBindingSet()
    .bindUniformSlice(0, u.offset, u.length)
    .bindTexture(1, draw.baseColorTexId ?? whiteTex)
    .bindSampler(2, draw.samplerId ?? frame.defaultMaterialSampler)
    .bindUniformSlice(3, sceneSlice.offset, sceneSlice.length)
    .bindTexture(4, draw.normalTexId ?? frame.defaultFlatNormalTexture)
    .bindTexture(5, draw.metallicRoughnessTexId ?? whiteTex)
    .bindTexture(6, draw.emissiveTexId ?? whiteTex)
    .bindTexture(7, draw.occlusionTexId ?? whiteTex);
  if (shadowDepth !== undefined) res.bindTexture(builder, 8, shadowDepth);
  else builder.bindTexture(8, frame.defaultShadowTexture);
  builder.bindSampler(9, frame.defaultShadowSampler);
  if (contactMask !== undefined) res.bindTexture(builder, 10, contactMask);
  else builder.bindTexture(10, whiteTex);
  if (draw.skinned === true && frame.fallbackSkinTexId !== undefined) {
    builder.bindDynamicTexture(11, frame.fallbackSkinTexId);
  } else if (instancePageSlice !== undefined) {
    builder.bindUniformSlice(11, instancePageSlice.offset, instancePageSlice.length);
  }
  builder.bindTextureView(12, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
    dimension: 'cube',
  });
  if (frame.fallbackClusterTexId !== undefined) {
    builder.bindDynamicTexture(13, frame.fallbackClusterTexId);
  }
  if (forwardHzb !== undefined) res.bindTexture(builder, 14, forwardHzb);
  else builder.bindTexture(14, whiteTex);
  if (forwardSsaoMask !== undefined) res.bindTexture(builder, 15, forwardSsaoMask);
  else builder.bindTexture(15, whiteTex);
  if (ssrHistoryRead !== undefined) res.bindTexture(builder, 28, ssrHistoryRead);
  else builder.bindTexture(28, whiteTex);
  return builder.finish();
}

const FALLBACK_INSTANCE_PAGE_SIZE = 128;

interface PreparedFallbackBatch {
  readonly draw: KernelUniformFallbackDraw;
  readonly binding: BindingSetId;
  readonly instanceCount: number;
  readonly instanced: boolean;
}

function isFallbackDrawInstancingEligible(draw: KernelUniformFallbackDraw): boolean {
  return (
    draw.skinned !== true &&
    (draw.depthBiasShaderId === undefined || draw.depthBiasShaderId === 0) &&
    (draw.primitiveTopology === undefined || draw.primitiveTopology === 'triangle-list')
  );
}

function sameOptionalArray(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
  len: number,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function canBatchFallbackDraws(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.meshId === b.meshId &&
    a.indexCount === b.indexCount &&
    a.vertexCount === b.vertexCount &&
    a.isUint32Index === b.isUint32Index &&
    a.firstIndex === b.firstIndex &&
    a.baseVertex === b.baseVertex &&
    a.firstVertex === b.firstVertex &&
    a.transparent === b.transparent &&
    a.additive === b.additive &&
    a.masked === b.masked &&
    a.alphaCutoff === b.alphaCutoff &&
    a.doubleSided === b.doubleSided &&
    a.cullMode === b.cullMode &&
    a.depthWrite === b.depthWrite &&
    a.depthTest === b.depthTest &&
    a.depthCompare === b.depthCompare &&
    a.unlit === b.unlit &&
    a.fog === b.fog &&
    a.vertexColors === b.vertexColors &&
    a.flipYBaseColor === b.flipYBaseColor &&
    a.hasAlphaTexture === b.hasAlphaTexture &&
    a.alphaTextureChannel === b.alphaTextureChannel &&
    a.roughness === b.roughness &&
    a.metallic === b.metallic &&
    a.normalScale === b.normalScale &&
    a.normalScaleY === b.normalScaleY &&
    a.specularIntensity === b.specularIntensity &&
    a.occlusionStrength === b.occlusionStrength &&
    a.envMapIntensity === b.envMapIntensity &&
    a.receiveShadow === b.receiveShadow &&
    a.lightingChannels === b.lightingChannels &&
    a.baseColorTexId === b.baseColorTexId &&
    a.normalTexId === b.normalTexId &&
    a.metallicRoughnessTexId === b.metallicRoughnessTexId &&
    a.emissiveTexId === b.emissiveTexId &&
    a.occlusionTexId === b.occlusionTexId &&
    a.samplerId === b.samplerId &&
    sameOptionalArray(a.baseColor, b.baseColor, 4) &&
    sameOptionalArray(a.tint, b.tint, 4) &&
    sameOptionalArray(a.emissive, b.emissive, 3) &&
    sameOptionalArray(a.uvTransform, b.uvTransform, 6)
  );
}

function encodeScene4BglDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  extraBindings: BindingSetId | 0,
  explicitRange: readonly [number, number] | undefined,
  explicitQueueRange?: readonly [number, number],
): void {
  if (frame.skipScene4BglDraw) return;
  const layerMask = frame.camera.cullMask ?? 0xffff_ffff;
  const overrideField =
    frame.overrideShaderId !== 0
      ? { overrideShader: frame.overrideShaderId }
      : !transparent &&
          frame.forwardSunShadowActive === true &&
          frame.shaders.pbrForwardSunShadow !== 0
        ? { overrideShader: frame.shaders.pbrForwardSunShadow }
        : {};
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
    return;
  }
  if (explicitRange !== undefined) return;
  const qMin = explicitQueueRange?.[0] ?? (transparent ? 2501 : 0);
  const qMax = explicitQueueRange?.[1] ?? (transparent ? 5000 : 2500);
  if (
    !transparent &&
    frame.geometryLane === 'automatic' &&
    !frame.occlusionCandidates &&
    frame.encodeDirectRowIndirectDraws?.(pass, {
      queueMin: qMin,
      queueMax: qMax,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      overrideShader: overrideField.overrideShader,
      passAttachmentId: 2,
      viewProj: frame.camera.viewProj,
    }) === true
  ) {
    return;
  }
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: transparent ? PASS_TAG_FORWARD_TRANSPARENT : PASS_TAG_FORWARD_OPAQUE,
    sortMode: transparent ? SORT_BACK_TO_FRONT : SORT_FRONT_TO_BACK,
    drawFlags:
      !transparent && frame.occlusionCandidates
        ? DRAW_FLAG_INSTANCING |
          DRAW_FLAG_OCCLUSION_CANDIDATES |
          (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
        : DRAW_FLAG_INSTANCING,
    queueMin: qMin,
    queueMax: qMax,
    layerMask,
    viewUniformOffset: frame.viewUniformOffset,
    viewUniformLength: frame.viewUniformLength,
    extraBindings,
    ...overrideField,
    passAttachmentId: 2,
  });
}

function encodeFallbackDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  fallbackBatches: readonly PreparedFallbackBatch[],
): void {
  let activeShader: ShaderProgramId | undefined;
  let activeStateBits = -1;
  for (let i = 0; i < fallbackBatches.length; i++) {
    const batch = fallbackBatches[i] as PreparedFallbackBatch;
    const draw = batch.draw;
    const shader = batch.instanced
      ? frame.shaders.uniformPbrInstanced
      : selectFallbackShader(frame, draw);
    const stateBits = fallbackDrawRenderStateBits(draw);
    if (activeShader !== shader || activeStateBits !== stateBits) {
      pass.setShaderPipeline(shader, stateBits, 2, draw.skinned === true ? 2 : 1);
      activeShader = shader;
      activeStateBits = stateBits;
    }
    pass.setBindGroup(0, batch.binding);
    pass.setVertexBuffer(0, draw.meshId);
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, batch.instanceCount, draw.firstIndex, draw.baseVertex, 0);
    } else {
      pass.draw(draw.vertexCount, batch.instanceCount, draw.firstVertex, 0);
    }
  }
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
): BindingSetId | 0 {
  if (backdropTex !== undefined) {
    const b = res.beginBindingSet();
    if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
    if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
    res.bindTexture(b, 2, backdropTex);
    return b.finish();
  }
  if (transparent) return 0;
  if (
    shadowDepth !== undefined ||
    frame.envCubeTextureId !== undefined ||
    contactMask !== undefined ||
    forwardHzb !== undefined ||
    ssrHistoryRead !== undefined ||
    forwardSsaoMask !== undefined
  ) {
    const b = res.beginBindingSet();
    if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
    if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
    if (contactMask !== undefined) res.bindTexture(b, 2, contactMask);
    if (forwardHzb !== undefined) res.bindTexture(b, 3, forwardHzb);
    if (ssrHistoryRead !== undefined) res.bindTexture(b, 4, ssrHistoryRead);
    if (forwardSsaoMask !== undefined) res.bindTexture(b, 5, forwardSsaoMask);
    frame.shadowBindSet = b.finish();
  } else {
    frame.shadowBindSet = 0;
  }
  return 0;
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
): Pick<KernelGraphRasterPassDesc<KernelStandardPipelineFrame>, 'prepare' | 'encode'> {
  let fallbackBytes: Uint8Array | undefined;
  let fallbackScratch: Float32Array | undefined;
  let pageScratch: Float32Array | undefined;
  let pageBytes: Uint8Array | undefined;
  const fallbackBatches: PreparedFallbackBatch[] = [];
  const customBindings: BindingSetId[] = [];
  let passExtraBindSet: BindingSetId | 0 = 0;
  return {
    prepare(frame, res) {
      prepareCustomDraws(
        transparent ? frame.customTransparentDraws : frame.customOpaqueDraws,
        res,
        customBindings,
      );
      if (frame.supportsScene4Bgl) {
        const extra = prepareScene4BglBindings(
          frame,
          res,
          transparent,
          shadowDepth,
          backdropTex,
          contactMask,
          transparent ? undefined : forwardHzb,
          transparent ? undefined : ssrHistoryRead,
          transparent ? undefined : forwardSsaoMask,
        );
        if (backdropTex !== undefined) passExtraBindSet = extra;
        return;
      }
      fallbackBatches.length = 0;
      fallbackScratch ??= new Float32Array(FALLBACK_UBO_FLOATS);
      fallbackBytes ??= new Uint8Array(fallbackScratch.buffer);
      let sceneSlice: { readonly offset: number; readonly length: number } | undefined;
      const skinOffsets = frame.fallbackSkinOffsets;
      const draws = frame.fallbackDraws;
      const total = draws.length;
      const canPage = frame.shaders.uniformPbrInstanced !== 0;
      let di = 0;
      while (di < total) {
        const draw = draws[di] as KernelUniformFallbackDraw;
        if (draw.transparent !== transparent) {
          di += 1;
          continue;
        }
        sceneSlice ??= res.writeUniform(frame.fallbackSceneUboBytes);
        if (canPage && isFallbackDrawInstancingEligible(draw)) {
          if (!transparent) {
            const slice: KernelUniformFallbackDraw[] = [];
            let cursor = di;
            while (slice.length < FALLBACK_INSTANCE_PAGE_SIZE && cursor < total) {
              const candidate = draws[cursor] as KernelUniformFallbackDraw;
              if (candidate.transparent !== false) {
                cursor += 1;
                continue;
              }
              if (!isFallbackDrawInstancingEligible(candidate)) break;
              slice.push(candidate);
              cursor += 1;
            }
            if (slice.length > 1) {
              const groups: KernelUniformFallbackDraw[][] = [];
              for (let si = 0; si < slice.length; si++) {
                const item = slice[si] as KernelUniformFallbackDraw;
                let placed = false;
                for (let gi = 0; gi < groups.length; gi++) {
                  const g = groups[gi] as KernelUniformFallbackDraw[];
                  if (canBatchFallbackDraws(g[0] as KernelUniformFallbackDraw, item)) {
                    g.push(item);
                    placed = true;
                    break;
                  }
                }
                if (!placed) groups.push([item]);
              }
              for (let gi = 0; gi < groups.length; gi++) {
                const group = groups[gi] as KernelUniformFallbackDraw[];
                const rep = group[0] as KernelUniformFallbackDraw;
                packUniformDrawScratch(fallbackScratch, rep, 0);
                const u = res.writeUniform(fallbackBytes);
                if (group.length > 1) {
                  pageScratch ??= new Float32Array(FALLBACK_INSTANCE_PAGE_SIZE * 16);
                  pageBytes ??= new Uint8Array(pageScratch.buffer);
                  for (let mi = 0; mi < group.length; mi++) {
                    pageScratch.set((group[mi] as KernelUniformFallbackDraw).worldMatrix, mi * 16);
                  }
                  const pageSlice = res.writeUniform(pageBytes);
                  const binding = bindFallbackDrawResources(
                    frame,
                    res,
                    rep,
                    u,
                    sceneSlice,
                    shadowDepth,
                    contactMask,
                    pageSlice,
                    forwardHzb,
                    forwardSsaoMask,
                    ssrHistoryRead,
                  );
                  fallbackBatches.push({
                    draw: rep,
                    binding,
                    instanceCount: group.length,
                    instanced: true,
                  });
                } else {
                  const binding = bindFallbackDrawResources(
                    frame,
                    res,
                    rep,
                    u,
                    sceneSlice,
                    shadowDepth,
                    contactMask,
                    undefined,
                    forwardHzb,
                    forwardSsaoMask,
                    ssrHistoryRead,
                  );
                  fallbackBatches.push({
                    draw: rep,
                    binding,
                    instanceCount: 1,
                    instanced: false,
                  });
                }
              }
              di = cursor;
              continue;
            }
          } else {
            let count = 1;
            let next = di + 1;
            while (count < FALLBACK_INSTANCE_PAGE_SIZE && next < total) {
              const candidate = draws[next] as KernelUniformFallbackDraw;
              if (candidate.transparent !== transparent) {
                next += 1;
                continue;
              }
              if (
                !isFallbackDrawInstancingEligible(candidate) ||
                !canBatchFallbackDraws(draw, candidate)
              ) {
                break;
              }
              count += 1;
              next += 1;
            }
            if (count > 1) {
              pageScratch ??= new Float32Array(FALLBACK_INSTANCE_PAGE_SIZE * 16);
              pageBytes ??= new Uint8Array(pageScratch.buffer);
              let packed = 0;
              let cursor = di;
              while (packed < count && cursor < total) {
                const member = draws[cursor] as KernelUniformFallbackDraw;
                cursor += 1;
                if (member.transparent !== transparent) continue;
                pageScratch.set(member.worldMatrix, packed * 16);
                packed += 1;
              }
              packUniformDrawScratch(fallbackScratch, draw, 0);
              const u = res.writeUniform(fallbackBytes);
              const pageSlice = res.writeUniform(pageBytes);
              const binding = bindFallbackDrawResources(
                frame,
                res,
                draw,
                u,
                sceneSlice,
                shadowDepth,
                undefined,
                pageSlice,
              );
              fallbackBatches.push({ draw, binding, instanceCount: count, instanced: true });
              di = cursor;
              continue;
            }
          }
        }
        const skinSlot = draw.skinned === true ? (skinOffsets[di] ?? 0) : 0;
        packUniformDrawScratch(fallbackScratch, draw, skinSlot);
        const u = res.writeUniform(fallbackBytes);
        const binding = bindFallbackDrawResources(
          frame,
          res,
          draw,
          u,
          sceneSlice,
          shadowDepth,
          transparent ? undefined : contactMask,
          undefined,
          transparent ? undefined : forwardHzb,
          transparent ? undefined : forwardSsaoMask,
          transparent ? undefined : ssrHistoryRead,
        );
        fallbackBatches.push({ draw, binding, instanceCount: 1, instanced: false });
        di += 1;
      }
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      if (frame.stencilRef !== undefined) {
        pass.setStencilReference(frame.stencilRef);
      }
      const customDraws = transparent ? frame.customTransparentDraws : frame.customOpaqueDraws;
      encodeCustomDraws(pass, customDraws, customBindings, true);
      if (frame.supportsScene4Bgl) {
        const extraBindings = backdropTex !== undefined ? passExtraBindSet : frame.shadowBindSet;
        encodeScene4BglDraws(
          pass,
          frame,
          transparent,
          extraBindings,
          bucketRange?.(frame),
          explicitQueueRange,
        );
      } else {
        encodeFallbackDraws(pass, frame, fallbackBatches);
      }
      encodeCustomDraws(pass, customDraws, customBindings, false);
    },
  };
}

function addOpaqueDepthPrepass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  depthTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const fbDepthF32 = new Float32Array(FALLBACK_DEPTH_UBO_FLOATS);
  const fbDepthBytes = new Uint8Array(fbDepthF32.buffer);
  const fbDepthPageScratch: { f32?: Float32Array; bytes?: Uint8Array } = {};
  const fbDepthBatches: PreparedFallbackDepthBatch[] = [];
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [],
    depthAttachment: {
      target: depthTarget,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    prepare(frame, res) {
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
        );
        return;
      }
      if (frame.skipScene4BglDraw) return;
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const hasCameraClip =
        frame.camera.clippingPlane !== undefined ||
        frame.camera.clippingPlane1 !== undefined ||
        frame.hasMaterialClipping === true ||
        frame.camera.hasLodTransition === true;
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 0,
        queueMax: 2449,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: hasCameraClip
          ? frame.shaders.depthPrepassMasked
          : frame.shaders.depthPrepass,
        passAttachmentId: 1,
      });
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2450,
        queueMax: 2450,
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
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2491,
        queueMax: 2500,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: hasCameraClip
          ? frame.shaders.depthPrepassMasked
          : frame.shaders.depthPrepass,
        passAttachmentId: 1,
      });
      if (frame.skinnedObjectCount > 0) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2451,
          queueMax: 2490,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: hasCameraClip
            ? frame.shaders.depthPrepassMaskedSkinned
            : frame.shaders.depthPrepassSkinned,
          passAttachmentId: 1,
        });
      }
    },
  });
}

function forwardDepthPrepassPassName(sampleCount: number | undefined): string {
  return (sampleCount ?? 1) > 1 ? 'standard-scene-surface-center' : 'standard-scene-surface-data';
}

export function addForwardHzbAndSsaoPrepasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  if (allocated.forwardPrepassDepth === undefined) return ok(undefined);
  const preRes = addOpaqueDepthPrepass(
    builder,
    forwardDepthPrepassPassName(topology.sampleCount),
    allocated.forwardPrepassDepth,
  );
  if (!preRes.ok) return preRes;
  const depthView = builder.view(allocated.forwardPrepassDepth, { aspect: 'depth-only' });

  if (allocated.forwardHzb !== undefined) {
    const hzb = allocated.forwardHzb;
    const mipCount = Math.max(1, topology.hzbMipCount ?? 1);
    const scale =
      topology.renderScale !== undefined && topology.renderScale < 0.999 ? topology.renderScale : 1;
    const baseW = Math.max(1, Math.round((topology.surfaceWidth ?? 1) * scale));
    const baseH = Math.max(1, Math.round((topology.surfaceHeight ?? 1) * scale));
    const mip0View = builder.view(hzb, { baseMipLevel: 0, mipLevelCount: 1 });
    let seedBg = 0;
    const seedRes = builder.addRasterPass('hzb-seed', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView],
      colorAttachments: [
        { target: mip0View, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, depthView);
        seedBg = b.finish();
      },
      encode(pass, frame) {
        if (seedBg === 0) return;
        pass.setViewport(0, 0, baseW, baseH, 0, 1);
        pass.setScissor(0, 0, baseW, baseH);
        pass.drawFullscreen(frame.shaders.hzbSeed, seedBg as BindingSetId);
      },
    });
    if (!seedRes.ok) return seedRes;

    let prevScratch: KernelGraphTextureHandle | undefined;
    for (let mip = 1; mip < mipCount; mip++) {
      const mipW = Math.max(1, baseW >>> mip);
      const mipH = Math.max(1, baseH >>> mip);
      const dstMipView = builder.view(hzb, { baseMipLevel: mip, mipLevelCount: 1 });
      if ((mip & 1) === 1) {
        const srcView = builder.view(hzb, { baseMipLevel: mip - 1, mipLevelCount: 1 });
        const scratchRes = builder.createTexture(`hzb-scratch-${mip}`, {
          format: 'r32float',
          width: mipW,
          height: mipH,
        });
        if (!scratchRes.ok) return scratchRes;
        const scratchTex = scratchRes.value;
        let redBg = 0;
        const redRes = builder.addRasterPass(`hzb-reduce-${mip}`, {
          when: (frame) => !frame.compositeOnly,
          reads: [srcView],
          colorAttachments: [
            { target: scratchTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, srcView);
            redBg = b.finish();
          },
          encode(pass, frame) {
            if (redBg === 0) return;
            pass.setViewport(0, 0, mipW, mipH, 0, 1);
            pass.setScissor(0, 0, mipW, mipH);
            pass.drawFullscreen(frame.shaders.hzbReduce, redBg as BindingSetId);
          },
        });
        if (!redRes.ok) return redRes;
        const copyRes = builder.addCopyTexturePass(`hzb-copy-${mip}`, {
          when: (frame) => !frame.compositeOnly,
          source: scratchTex,
          destination: dstMipView,
          width: mipW,
          height: mipH,
        });
        if (!copyRes.ok) return copyRes;
        prevScratch = scratchTex;
      } else {
        const srcTex = prevScratch;
        if (srcTex === undefined) continue;
        let redBg = 0;
        const redRes = builder.addRasterPass(`hzb-reduce-${mip}`, {
          when: (frame) => !frame.compositeOnly,
          reads: [srcTex],
          colorAttachments: [
            { target: dstMipView, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, srcTex);
            redBg = b.finish();
          },
          encode(pass, frame) {
            if (redBg === 0) return;
            pass.setViewport(0, 0, mipW, mipH, 0, 1);
            pass.setScissor(0, 0, mipW, mipH);
            pass.drawFullscreen(frame.shaders.hzbReduce, redBg as BindingSetId);
          },
        });
        if (!redRes.ok) return redRes;
      }
    }
  }

  if (allocated.forwardSsaoMask !== undefined) {
    const aoMask = allocated.forwardSsaoMask;
    let ssaoBg = 0;
    const ssaoRes = builder.addRasterPass('ssao-calc', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView],
      colorAttachments: [
        { target: aoMask, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      prepare(frame, res) {
        const u = res.writeUniform(frame.aoUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, depthView);
        b.bindUniformSlice(1, u.offset, u.length);
        ssaoBg = b.finish();
      },
      encode(pass, frame) {
        if (ssaoBg === 0) return;
        pass.drawFullscreen(frame.shaders.ssaoFullDepth, ssaoBg as BindingSetId);
      },
    });
    if (!ssaoRes.ok) return ssaoRes;
  }

  return ok(undefined);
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

export function addContactShadowPrepasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  contactDepth: KernelGraphTextureHandle,
  contactMask: KernelGraphTextureHandle | undefined,
): Result<void, KernelError> {
  const fbDepthF32 = new Float32Array(FALLBACK_DEPTH_UBO_FLOATS);
  const fbDepthBytes = new Uint8Array(fbDepthF32.buffer);
  const fbDepthPageScratch: { f32?: Float32Array; bytes?: Uint8Array } = {};
  const fbDepthBatches: PreparedFallbackDepthBatch[] = [];
  const depthPass = builder.addRasterPass('standard-contact-depth', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [],
    depthAttachment: {
      target: contactDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    prepare(frame, res) {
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
        );
        return;
      }
      if (frame.skipScene4BglDraw) return;
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const hasCameraClip =
        frame.camera.clippingPlane !== undefined ||
        frame.camera.clippingPlane1 !== undefined ||
        frame.hasMaterialClipping === true ||
        frame.camera.hasLodTransition === true;
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_OPAQUE,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 0,
        queueMax: 2449,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: hasCameraClip
          ? frame.shaders.depthPrepassMasked
          : frame.shaders.depthPrepass,
        passAttachmentId: 1,
      });
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_OPAQUE,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2450,
        queueMax: 2450,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: frame.shaders.depthPrepassMasked,
        passAttachmentId: 1,
      });
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_OPAQUE,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2491,
        queueMax: 2500,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: hasCameraClip
          ? frame.shaders.depthPrepassMasked
          : frame.shaders.depthPrepass,
        passAttachmentId: 1,
      });
      if (frame.skinnedObjectCount > 0) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2451,
          queueMax: 2489,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: hasCameraClip
            ? frame.shaders.depthPrepassMaskedSkinned
            : frame.shaders.depthPrepassSkinned,
          passAttachmentId: 1,
        });
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2490,
          queueMax: 2490,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: frame.shaders.depthPrepassMaskedSkinned,
          passAttachmentId: 1,
        });
      }
    },
  });
  if (!depthPass.ok) return depthPass;
  if (contactMask === undefined) return ok(undefined);

  const depthView = builder.view(contactDepth, { aspect: 'depth-only' });
  let maskBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('standard-contact-mask', {
    when: (frame) => !frame.compositeOnly,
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
      if (!tryIndirectCoverage(0, 2349, frame.shaders.depthPrepassMasked)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 0,
          queueMax: 2349,
          layerMask: mask,
          viewUniformOffset: viewOffset,
          viewUniformLength: viewLength,
          overrideShader: frame.shaders.depthPrepassMasked,
          passAttachmentId: 1,
        });
      }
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
        const shader =
          entry.depthPrepassShaderId ??
          (isSkinnedOpaqueQueue(entry.queue)
            ? frame.shaders.depthPrepassMaskedSkinned
            : frame.shaders.depthPrepassMasked);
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
      if (
        frame.customShadowQueues.length === 0 &&
        !tryIndirectCoverage(2491, 2500, frame.shaders.depthPrepass)
      ) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2491,
          queueMax: 2500,
          layerMask: mask,
          viewUniformOffset: viewOffset,
          viewUniformLength: viewLength,
          overrideShader: frame.shaders.depthPrepass,
          passAttachmentId: 1,
        });
      }
    },
  });
  if (!passRes.ok) return passRes;
  allocated.targets.setExtra('output-depth', depthRes.value);
  return ok(undefined);
}

export function addForwardDepthPrepass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  hasStencil: boolean,
  usePositionOnly = true,
): Result<void, KernelError> {
  return builder.addRasterPass('standard-forward-depth-prepass', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [],
    depthAttachment: {
      target: mainDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(hasStencil
        ? { stencilLoadOp: 'clear' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const hasClipping =
        frame.camera.clippingPlane !== undefined ||
        frame.camera.clippingPlane1 !== undefined ||
        frame.hasMaterialClipping === true ||
        frame.camera.hasLodTransition === true;
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 0,
        queueMax: 2349,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: hasClipping
          ? frame.shaders.depthPrepassMasked
          : usePositionOnly
            ? frame.shaders.depthPositionOnly
            : frame.shaders.depthPrepass,
        passAttachmentId: 1,
      });
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_DEPTH_PREPASS,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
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
        if (entry === undefined) continue;
        if (entry.queue > 2500) continue;
        // Skinned custom-shadow queues (2451..2490) without a dedicated skinned depth-prepass
        // shader are handled by the skinned depth-prepass block below; never bind the
        // non-skinned 48-byte-stride `depthPrepassMasked` shader to an 80-byte skinned VB.
        if (isSkinnedOpaqueQueue(entry.queue) && entry.depthPrepassShaderId === undefined) {
          continue;
        }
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
          overrideShader: entry.depthPrepassShaderId ?? frame.shaders.depthPrepassMasked,
          passAttachmentId: 1,
        });
      }
      if (frame.customShadowQueues.length === 0) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_DEPTH_PREPASS,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2491,
          queueMax: 2500,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: hasClipping
            ? frame.shaders.depthPrepassMasked
            : frame.shaders.depthPrepass,
          passAttachmentId: 1,
        });
      }
      if (frame.skinnedObjectCount > 0) {
        const hasCustomDepthPrepass = (
          entry: KernelStandardPipelineFrame['customShadowQueues'][number],
        ) => entry.depthPrepassShaderId !== undefined;
        forEachUnexcludedQueueRange(
          SKINNED_OPAQUE_QUEUE_MIN,
          2489,
          frame.customShadowQueues,
          hasCustomDepthPrepass,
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
                ? frame.shaders.depthPrepassMaskedSkinned
                : frame.shaders.depthPrepassSkinned,
              passAttachmentId: 1,
            });
          },
        );
        forEachUnexcludedQueueRange(
          2490,
          SKINNED_OPAQUE_QUEUE_MAX,
          frame.customShadowQueues,
          hasCustomDepthPrepass,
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
              overrideShader: frame.shaders.depthPrepassMaskedSkinned,
              passAttachmentId: 1,
            });
          },
        );
      }
    },
  });
}

export function addForwardScreenShadowProjectionPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  forwardShadowMask: KernelGraphTextureHandle,
  neutral: boolean,
  hasStencil: boolean,
): Result<void, KernelError> {
  if (neutral) {
    return builder.addRasterPass(FORWARD_DIRECTIONAL_SHADOW_PASS, {
      when: (frame) => !frame.compositeOnly,
      colorAttachments: [
        { target: forwardShadowMask, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      encode() {},
    });
  }
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  let projViewBg: BindingSetId = 0 as BindingSetId;
  let projDepthBg: BindingSetId = 0 as BindingSetId;
  const corners = new Float64Array(32);
  return builder.addRasterPass(FORWARD_DIRECTIONAL_SHADOW_PASS, {
    when: (frame) => !frame.compositeOnly,
    reads: [...reads, depthView],
    colorAttachments: [
      { target: forwardShadowMask, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    depthAttachment: {
      target: mainDepth,
      readOnly: true,
      ...(hasStencil ? { stencilReadOnly: true as const } : {}),
    },
    prepare(frame, res) {
      const u = res.writeUniform(frame.forwardShadowProjUboBytes ?? new Uint8Array(560));
      const b0 = res.beginBindingSet();
      if (shadowDepth !== undefined) res.bindTexture(b0, 0, shadowDepth);
      b0.bindUniformSlice(1, u.offset, u.length);
      b0.bindUniformSlice(2, frame.viewUniformOffset, frame.viewUniformLength);
      projViewBg = b0.finish();
      const b1 = res.beginBindingSet();
      res.bindTexture(b1, 0, depthView);
      projDepthBg = b1.finish();
    },
    encode(pass, frame) {
      const cfg = frame.forwardScreenShadow;
      if (cfg === undefined || !cfg.enabled) return;
      const { width: w, height: h } = resolveRenderScaledExtent(
        frame.width,
        frame.height,
        frame.renderScale,
      );
      const drawDirectional = cfg.directional || cfg.contact || cfg.ambientOcclusion;
      if (drawDirectional) {
        const dirShader =
          cfg.format === 'r8unorm'
            ? frame.shaders.forwardShadowDirR8
            : frame.shaders.forwardShadowDirRgba;
        pass.setViewport(0, 0, w, h, 0, 1);
        pass.setScissor(0, 0, w, h);
        pass.setShaderPipeline(dirShader, 0, 1, 0);
        pass.setBindGroup(0, projViewBg);
        pass.setBindGroup(1, projDepthBg);
        pass.draw(3, 1, 0, 0);
      }
      const getPunctual = frame.getForwardShadowPunctualShader;
      if (getPunctual === undefined || cfg.plan.lights.length === 0) return;
      const reflected = frame.forwardShadowCameraReflected === true;
      const spotVols = frame.forwardShadowSpotVps;
      for (let i = 0; i < cfg.plan.lights.length; i++) {
        const item = cfg.plan.lights[i];
        if (item === undefined) continue;
        const light = frame.lights?.[item.slot];
        if (light === undefined) continue;
        const rect =
          item.kind === 'point'
            ? computePointShadowBounds(
                light.position ?? [0, 0, 0],
                light.range ?? 10,
                frame.camera.viewProj,
                w,
                h,
              )
            : (() => {
                const vol = spotVols?.[item.spotSlot];
                return vol !== undefined
                  ? computeSpotShadowBounds(vol, corners, w, h)
                  : computePointShadowBounds(
                      light.position ?? [0, 0, 0],
                      light.range ?? 10,
                      frame.camera.viewProj,
                      w,
                      h,
                    );
              })();
        if (rect === undefined) continue;
        const vertexEntry =
          rect.volume !== undefined
            ? item.kind === 'point'
              ? ('vs_point_volume' as const)
              : ('vs_spot_volume' as const)
            : ('vs_punctual' as const);
        const fragmentEntry =
          item.kind === 'point'
            ? item.shadowFilter === 1
              ? ('fs_point_basic' as const)
              : ('fs_point' as const)
            : cfg.gatherSpot
              ? ('fs_spot_gather' as const)
              : cfg.spotMode === 'compact'
                ? ('fs_spot_compact' as const)
                : ('fs_spot' as const);
        const writeMask = 1 << item.channel;
        const cullMode =
          rect.volume === undefined
            ? ('none' as const)
            : reflected === (rect.volume === 'front')
              ? ('front' as const)
              : ('back' as const);
        const depthCompare =
          rect.volume === 'front' ? ('greater-equal' as const) : ('always' as const);
        const shaderId = getPunctual(
          vertexEntry,
          fragmentEntry,
          writeMask,
          cullMode,
          depthCompare,
          mainDepth.format,
        );
        if (shaderId === 0) continue;
        pass.setScissor(rect.x, rect.y, rect.width, rect.height);
        pass.setViewport(0, 0, w, h, 0, rect.volume !== undefined ? 1 : rect.depth);
        pass.setShaderPipeline(shaderId, 0, 1, 0);
        pass.setBindGroup(0, projViewBg);
        pass.setBindGroup(1, projDepthBg);
        const verts = rect.volume !== undefined ? (item.kind === 'point' ? 60 : 36) : 3;
        pass.draw(verts, 1, 0, item.slot);
      }
    },
  });
}

export function addForwardScreenShadowOpaquePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  forwardShadowMask: KernelGraphTextureHandle,
  hasBackgroundPass: boolean,
  hasStencil: boolean,
  lightFunctionAtlas?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const reads: KernelGraphTextureHandle[] = [forwardShadowMask];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  let maskBindSet: BindingSetId | 0 = 0;
  const customBindings: BindingSetId[] = [];
  return builder.addRasterPass('standard-forward-opaque', {
    when: (frame) => !frame.compositeOnly,
    reads,
    colorAttachments: colorTargets.map((target, idx) => ({
      target,
      loadOp: hasBackgroundPass && idx === 0 ? ('load' as const) : ('clear' as const),
      storeOp: 'store' as const,
      clearColor: (frame: KernelStandardPipelineFrame) => frame.clearColor,
    })),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    prepare(frame, res) {
      prepareCustomDraws(frame.customOpaqueDraws, res, customBindings);
      prepareScene4BglBindings(frame, res, false, shadowDepth, undefined, undefined);
      const b = res.beginBindingSet();
      if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
      if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
      res.bindTexture(b, 2, forwardShadowMask);
      maskBindSet = b.finish();
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      if (frame.stencilRef !== undefined) {
        pass.setStencilReference(frame.stencilRef);
      }
      encodeCustomDraws(pass, frame.customOpaqueDraws, customBindings, true);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const tryIndirectFss = (
        queueMin: number,
        queueMax: number,
        overrideShader?: ShaderProgramId,
      ): boolean =>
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
        }) === true;
      if (!tryIndirectFss(0, 2349, frame.shaders.forwardScreenShadowReceiver)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 0,
          queueMax: 2349,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          extraBindings: maskBindSet,
          overrideShader: frame.shaders.forwardScreenShadowReceiver,
          passAttachmentId: 2,
        });
      }
      if (!tryIndirectFss(2450, 2450, frame.shaders.forwardScreenShadowReceiver)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2450,
          queueMax: 2450,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          extraBindings: maskBindSet,
          overrideShader: frame.shaders.forwardScreenShadowReceiver,
          passAttachmentId: 2,
        });
      }
      for (let q = 0; q < frame.customShadowQueues.length; q++) {
        const entry = frame.customShadowQueues[q];
        if (entry === undefined) continue;
        if (entry.queue > 2500) continue;
        if (isSkinnedOpaqueQueue(entry.queue) && entry.screenShadowShaderId === undefined) {
          continue;
        }
        const shader = entry.screenShadowShaderId ?? frame.shaders.forwardScreenShadowReceiver;
        if (!tryIndirectFss(entry.queue, entry.queue, shader)) {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_FORWARD_OPAQUE,
            sortMode: SORT_MATERIAL_PSO,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: entry.queue,
            queueMax: entry.queue,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            extraBindings: maskBindSet,
            overrideShader: shader,
            passAttachmentId: 2,
          });
        }
      }
      if (frame.customShadowQueues.length === 0 && !tryIndirectFss(2491, 2500)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2491,
          queueMax: 2500,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          extraBindings: maskBindSet,
          passAttachmentId: 2,
        });
      }
      if (frame.skinnedObjectCount > 0) {
        forEachUnexcludedQueueRange(
          SKINNED_OPAQUE_QUEUE_MIN,
          SKINNED_OPAQUE_QUEUE_MAX,
          frame.customShadowQueues,
          (entry) => entry.screenShadowShaderId !== undefined,
          (qMin, qMax) => {
            if (!tryIndirectFss(qMin, qMax)) {
              pass.drawRenderers({
                cullId: frame.mainCullId,
                passTag: PASS_TAG_FORWARD_OPAQUE,
                sortMode: SORT_MATERIAL_PSO,
                drawFlags: DRAW_FLAG_INSTANCING,
                queueMin: qMin,
                queueMax: qMax,
                layerMask: mask,
                viewUniformOffset: frame.viewUniformOffset,
                viewUniformLength: frame.viewUniformLength,
                extraBindings: maskBindSet,
                passAttachmentId: 2,
              });
            }
          },
        );
      }
      encodeCustomDraws(pass, frame.customOpaqueDraws, customBindings, false);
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
  );
  const transpCmds = topology.hasTransparent
    ? sceneDrawCommands(true, allocated.shadowDepth)
    : undefined;
  let bgSet = 0;
  let bgMode: 'none' | 'cube' | '2d' | 'skybox' = 'none';
  const reads: KernelGraphTextureHandle[] = [];
  if (allocated.shadowDepth !== undefined) reads.push(allocated.shadowDepth);
  const lightFnAtlas = allocated.targets.extras['light-function-atlas'];
  if (lightFnAtlas !== undefined) reads.push(lightFnAtlas);
  return builder.addRasterPass('standard-forward-direct', {
    when: (frame) => !frame.compositeOnly,
    reads,
    colorAttachments: allocated.sceneColorTargets.map((target, idx) => {
      const resolveTarget = isMsaa ? allocated.resolveColorTargets?.[idx] : undefined;
      return {
        target,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
        mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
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
      stencilLoadOp: 'clear',
      stencilStoreOp: 'discard',
      clearStencil: 0,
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

export function addOpaqueScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  keepMsaaStore: boolean,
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
): Result<void, KernelError> {
  const directImportedColor = hasImportedColor && !isMsaa;
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (contactMask !== undefined) reads.push(contactMask);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  if (forwardHzb !== undefined) reads.push(forwardHzb);
  if (ssrHistoryRead !== undefined) reads.push(ssrHistoryRead);
  if (forwardSsaoMask !== undefined) reads.push(forwardSsaoMask);
  const drawCmds = sceneDrawCommands(
    false,
    shadowDepth,
    undefined,
    undefined,
    contactMask,
    undefined,
    forwardHzb,
    ssrHistoryRead,
    forwardSsaoMask,
  );
  const earlyRes = builder.addRasterPass(
    retest ? 'standard-forward-opaque-retest' : 'standard-forward-opaque',
    {
      when: retest
        ? (frame) => !frame.compositeOnly && frame.occlusionIndirect?.() === true
        : (frame) => !frame.compositeOnly,
      reads,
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
          loadOp: retest
            ? 'load'
            : hasBackgroundPass && idx === 0
              ? 'load'
              : directImportedColor
                ? (frame) => frame.clearColorOp
                : 'clear',
          storeOp:
            resolveTarget !== undefined && !keepMsaaStore && !twoPhaseHzb ? 'discard' : 'store',
          clearColor: (frame) => frame.clearColor,
        };
      }),
      depthAttachment: {
        target: mainDepth,
        loadOp:
          retest || hasPrepopulatedDepth
            ? 'load'
            : hasImportedDepth && !isMsaa
              ? (frame) => frame.clearDepthOp
              : 'clear',
        storeOp: 'store',
        clearDepth: 0.0,
        ...(hasStencil
          ? {
              stencilLoadOp:
                retest || hasPrepopulatedDepth ? ('load' as const) : ('clear' as const),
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
    },
  );
  if (!earlyRes.ok || !twoPhaseHzb || retest) return earlyRes;

  const hzbRes = builder.addComputePass('standard-opaque-hzb-cull', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [builder.view(mainDepth, { aspect: 'depth-only' })],
    encode() {
      // Real GPU early-depth HZB pyramid + late occlusion cull is encoded in WgpuKernelExecutor
      // at this compute pass boundary between standard-forward-opaque (early) and late.
    },
  });
  if (!hzbRes.ok) return hzbRes;

  return builder.addRasterPass('standard-forward-opaque-late', {
    when: (frame) => !frame.compositeOnly,
    reads,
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
        storeOp: resolveTarget !== undefined && !keepMsaaStore ? 'discard' : 'store',
        clearColor: (frame) => frame.clearColor,
      };
    }),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      clearDepth: 0.0,
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    ...drawCmds,
  });
}

export function addTransparentScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTargets: readonly KernelGraphTextureHandle[] | undefined,
  keepMsaaStore: boolean,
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
): Result<void, KernelError> {
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (backdropTex !== undefined) reads.push(backdropTex);
  else if (contactMask !== undefined) reads.push(contactMask);
  if (opaqueDepthSnapshot !== undefined) reads.push(opaqueDepthSnapshot);
  if (opaqueColorSnapshot !== undefined) reads.push(opaqueColorSnapshot);
  return builder.addRasterPass(passName, {
    reads,
    when:
      when === undefined
        ? (frame) => !frame.compositeOnly
        : (frame) => !frame.compositeOnly && when(frame),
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
        storeOp: resolveTarget !== undefined && !keepMsaaStore ? 'discard' : 'store',
      };
    }),
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    ...sceneDrawCommands(
      true,
      shadowDepth,
      backdropTex,
      bucketRange,
      undefined,
      explicitQueueRange,
    ),
  });
}

export function addTransmissionScenePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  transpTargets: readonly KernelGraphTextureHandle[],
  transpResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  preResolvedBackdrop?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const hasImportedColor = topology.directTargetOutput === true;
  const hasStencil = topology.hasStencil === true;
  const composedColor = isMsaa ? allocated.hdrColor : allocated.targets.currentColor;
  let backdropTex: KernelGraphTextureHandle;
  if (preResolvedBackdrop !== undefined) {
    backdropTex = preResolvedBackdrop;
  } else {
    const backdropRes = builder.createTexture('standard-transmission-bg', {
      format: composedColor.format,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      mipLevelCount: 0,
      fullMipChain: true,
    });
    if (!backdropRes.ok) return backdropRes;
    backdropTex = backdropRes.value;
  }

  const pre = addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    'standard-transparent-pre',
    undefined,
    (frame) => [0, frame.camera.transmissionPreEnd ?? 0],
    (frame) => (frame.camera.transmissionPreEnd ?? 0) > 0,
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
  );
  if (!pre.ok) return pre;

  const copy1 = builder.addCopyTexturePass('standard-transmission-copy-1', {
    source: composedColor,
    destination: backdropTex,
    ...(preResolvedBackdrop === undefined
      ? {}
      : { when: (frame) => (frame.camera.transmissionPreEnd ?? 0) > 0 }),
  });
  if (!copy1.ok) return copy1;

  const mipgen1 = builder.addMipGenPass(
    'standard-transmission-mipgen-1',
    backdropTex,
    (frame) => frame.camera.hasRoughTransmission !== false,
  );
  if (!mipgen1.ok) return mipgen1;

  const back = addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    'standard-transmission-back',
    backdropTex,
    (frame) => [frame.camera.transmissionPreEnd ?? 0, frame.camera.transmissionBackEnd ?? 0],
    (frame) => (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0),
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
  );
  if (!back.ok) return back;

  const copy2 = builder.addCopyTexturePass('standard-transmission-copy-2', {
    source: composedColor,
    destination: backdropTex,
    when: (frame) =>
      (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0),
  });
  if (!copy2.ok) return copy2;

  const mipgen2 = builder.addMipGenPass(
    'standard-transmission-mipgen-2',
    backdropTex,
    (frame) =>
      (frame.camera.transmissionBackEnd ?? 0) > (frame.camera.transmissionPreEnd ?? 0) &&
      frame.camera.hasRoughTransmission !== false,
  );
  if (!mipgen2.ok) return mipgen2;

  return addTransparentScenePass(
    builder,
    transpTargets,
    transpResolve,
    topology.hasDebugLines,
    allocated.mainDepth,
    allocated.shadowDepth,
    hasImportedColor,
    isMsaa,
    hasStencil,
    'standard-forward-transparent',
    backdropTex,
    (frame) =>
      frame.camera.transparentQueueCount === undefined
        ? undefined
        : [frame.camera.transmissionBackEnd ?? 0, frame.camera.transparentQueueCount],
    undefined,
    undefined,
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    topology.hasWaterSlw === true ? [2551, 5000] : undefined,
  );
}

export function addDepthResolvePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  msaaDepth: KernelGraphTextureHandle,
  externalDepth: KernelGraphTextureHandle,
  passName = 'standard-depth-resolve',
  isMsaa = true,
  scale?: number,
): Result<void, KernelError> {
  const depthView = builder.view(msaaDepth, { aspect: 'depth-only' });
  const scaleDesc = scale !== undefined && scale < 0.999 ? { scale } : {};
  const dummyColor = builder.createTexture(`${passName}-dummy`, {
    format: 'r8unorm',
    ...scaleDesc,
  });
  if (!dummyColor.ok) return dummyColor;
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView],
    colorAttachments: [
      {
        target: dummyColor.value,
        loadOp: 'clear',
        storeOp: 'discard',
        clearColor: [0, 0, 0, 0],
      },
    ],
    depthAttachment: {
      target: externalDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(
        isMsaa ? frame.shaders.depthResolveMsaa : frame.shaders.shadowTileExtract,
        bg as BindingSetId,
      );
    },
  });
}

const BLOOM_MIP_SCALES = [0.5, 0.25, 0.125, 0.0625, 0.03125] as const;

function addBloomHorizontalStep(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  level: number,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(name, {
    when: (frame) => !frame.compositeOnly,
    reads: [src],
    colorAttachments: [
      { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const bytes = (frame.bloomBlurHorizUboBytes?.[level] ??
        frame.bloomBlurUboBytes[level * 2]) as Uint8Array;
      const u = res.writeUniform(bytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.shaders.bloomBlurH ?? frame.shaders.bloomBlurV;
      pass.drawFullscreen(shader, bg as BindingSetId);
    },
  });
}

function addBloomVerticalMergeStep(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  src: KernelGraphTextureHandle,
  coarser: KernelGraphTextureHandle | undefined,
  dst: KernelGraphTextureHandle,
  level: number,
): Result<void, KernelError> {
  let bg = 0;
  const coarserTex = coarser ?? src;
  return builder.addRasterPass(name, {
    when: (frame) => !frame.compositeOnly,
    reads: coarser !== undefined ? [src, coarser] : [src],
    colorAttachments: [
      { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const bytes = (frame.bloomBlurVertUboBytes?.[level] ??
        frame.bloomBlurUboBytes[level * 2 + 1]) as Uint8Array;
      const u = res.writeUniform(bytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      res.bindTexture(b, 1, coarserTex);
      b.bindSampler(2, frame.postSampler).bindUniformSlice(3, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.bloomBlurV, bg as BindingSetId);
    },
  });
}

export function addBloomPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  _hdrFormat: GPUTextureFormat,
  bloomFormat: GPUTextureFormat,
  bloomPrefilter: boolean,
  accumulateOnly = false,
  surfaceWidth = 1,
  surfaceHeight = 1,
  supportsCompute = true,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  const hdrIn = targets.currentColor;
  const preHalf = targets.extras['post-scene-color-half'];
  const hasExactSize = surfaceWidth > 1 && surfaceHeight > 1;
  const levelSizes: Array<readonly [number, number]> = [];
  let pw = Math.max(1, Math.ceil(surfaceWidth / 2));
  let ph = Math.max(1, Math.ceil(surfaceHeight / 2));
  levelSizes.push([pw, ph]);
  for (let level = 1; level < BLOOM_MIP_SCALES.length; level++) {
    pw = Math.max(1, Math.ceil(pw / 2));
    ph = Math.max(1, Math.ceil(ph / 2));
    levelSizes.push([pw, ph]);
  }

  // Step 1: Produce half-resolution Bloom seed L0.
  // Reuse `post-scene-color-half` directly when threshold prefiltering is off (zero redundant copy).
  let seed0: KernelGraphTextureHandle;
  if (preHalf !== undefined && !bloomPrefilter) {
    seed0 = preHalf;
  } else {
    const extractSrc = preHalf ?? hdrIn;
    const [l0w, l0h] = levelSizes[0] as readonly [number, number];
    const bright = builder.createTexture(
      'standard-bloom-bright',
      hasExactSize
        ? { format: bloomFormat, width: l0w, height: l0h }
        : { format: bloomFormat, scale: 0.5 },
    );
    if (!bright.ok) return bright;
    let bgExtract = 0;
    const rBright = builder.addRasterPass('standard-bloom-extract', {
      when: (frame) => !frame.compositeOnly,
      reads: [extractSrc],
      colorAttachments: [
        { target: bright.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare(frame, res) {
        const u = res.writeUniform(frame.bloomUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, extractSrc);
        b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
        bgExtract = b.finish();
      },
      encode(pass, frame) {
        pass.drawFullscreen(frame.shaders.bloomExtractH, bgExtract as BindingSetId);
      },
    });
    if (!rBright.ok) return rBright;
    seed0 = bright.value;
  }

  // Step 2: 4-level box-reduction pyramid L1..L4 consumed directly by coarse-to-fine blur.
  // Single compute pass on WebGPU/Dawn (`rgba16float` storage outputs); 4 raster passes on WebGL2.
  const levels: KernelGraphTextureHandle[] = [seed0];
  const pyrTargets: KernelGraphTextureHandle[] = [];
  const pyrFormat: GPUTextureFormat = supportsCompute ? 'rgba16float' : bloomFormat;
  for (let level = 1; level < BLOOM_MIP_SCALES.length; level++) {
    const [lw, lh] = levelSizes[level] as readonly [number, number];
    const tRes = builder.createTexture(
      `bloom-downsample-${level}`,
      hasExactSize
        ? { format: pyrFormat, width: lw, height: lh }
        : { format: pyrFormat, scale: BLOOM_MIP_SCALES[level] as number },
    );
    if (!tRes.ok) return tRes;
    pyrTargets.push(tRes.value);
    levels.push(tRes.value);
  }
  if (supportsCompute) {
    const [lvl1W, lvl1H] = levelSizes[1] as readonly [number, number];
    let dsBg = 0;
    const dsPass = builder.addComputePass('bloom-downsample', {
      textureReads: [seed0],
      textureWrites: pyrTargets,
      when: (frame) => !frame.compositeOnly && frame.shaders.bloomDownsample4 !== 0,
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, seed0);
        for (let i = 0; i < pyrTargets.length; i++) {
          const target = pyrTargets[i];
          if (target !== undefined) res.bindTexture(b, i + 1, target);
        }
        dsBg = b.finish();
      },
      encode(pass, frame) {
        if (dsBg === 0 || frame.shaders.bloomDownsample4 === 0) return;
        const w = hasExactSize ? lvl1W : Math.max(1, Math.ceil(frame.width / 4));
        const h = hasExactSize ? lvl1H : Math.max(1, Math.ceil(frame.height / 4));
        pass.dispatch(
          frame.shaders.bloomDownsample4,
          dsBg as BindingSetId,
          0,
          0,
          Math.ceil(w / 8),
          Math.ceil(h / 8),
          1,
        );
      },
    });
    if (!dsPass.ok) return dsPass;
  } else {
    for (let i = 0; i < pyrTargets.length; i++) {
      const srcTex = (i === 0 ? seed0 : pyrTargets[i - 1]) as KernelGraphTextureHandle;
      const dstTex = pyrTargets[i] as KernelGraphTextureHandle;
      const [dw, dh] = levelSizes[i + 1] as readonly [number, number];
      let levelBg = 0;
      const levelPass = builder.addRasterPass(`bloom-downsample-${i + 1}`, {
        when: (frame) => !frame.compositeOnly,
        reads: [srcTex],
        colorAttachments: [
          { target: dstTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcTex);
          levelBg = b.finish();
        },
        encode(pass, frame) {
          const sh = frame.shaders.bloomDownsampleRaster ?? 0;
          if (levelBg === 0 || sh === 0) return;
          if (hasExactSize) {
            pass.setViewport(0, 0, dw, dh, 0, 1);
            pass.setScissor(0, 0, dw, dh);
          }
          pass.setShaderPipeline(sh, 0, 1, 0);
          pass.setBindGroup(1, levelBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
        },
      });
      if (!levelPass.ok) return levelPass;
    }
  }

  // Step 3: Coarse-to-fine separable Gaussian + progressive accumulation in `bloomFormat`
  // (`rg11b10ufloat` 4 B/px when supported, `rgba16float` fallback otherwise).
  let coarserV: KernelGraphTextureHandle | undefined;
  for (let level = BLOOM_MIP_SCALES.length - 1; level >= 0; level--) {
    const scale = BLOOM_MIP_SCALES[level] as number;
    const [lw, lh] = levelSizes[level] as readonly [number, number];
    const texDesc = hasExactSize
      ? { format: bloomFormat, width: lw, height: lh }
      : { format: bloomFormat, scale };
    const texH = builder.createTexture(`standard-bloom-h${level}`, texDesc);
    if (!texH.ok) return texH;
    const texV = builder.createTexture(`standard-bloom-v${level}`, texDesc);
    if (!texV.ok) return texV;

    const rH = addBloomHorizontalStep(
      builder,
      `standard-bloom-blur-h${level}`,
      levels[level] as KernelGraphTextureHandle,
      texH.value,
      level,
    );
    if (!rH.ok) return rH;
    const rV = addBloomVerticalMergeStep(
      builder,
      `standard-bloom-blur-v${level}`,
      texH.value,
      coarserV,
      texV.value,
      level,
    );
    if (!rV.ok) return rV;
    coarserV = texV.value;
  }

  const accumulatedBloom = coarserV as KernelGraphTextureHandle;
  if (accumulateOnly) {
    // `v0` already holds the normalized half-resolution coarse-to-fine accumulation.
    return ok(accumulatedBloom);
  }

  // Step 4: Single-tap full-resolution additive composite (replaces 5-mip full-res composite!).
  let bgComp = 0;
  const comp = builder.addRasterPass('standard-bloom-composite', {
    when: (frame) => !frame.compositeOnly,
    reads: [accumulatedBloom],
    colorAttachments: [{ target: hdrIn, loadOp: 'load', storeOp: 'store' }],
    prepare(frame, res) {
      const u = res.writeUniform(frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, accumulatedBloom);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bgComp = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.bloomComposite, bgComp as BindingSetId);
    },
  });
  return comp.ok ? ok(undefined) : comp;
}

const NEUTRAL_TONEMAP_AE_CANDIDATE_BYTES = new Uint8Array(new Float32Array([1, 1, 1, 1]).buffer);

export function resolveTonemapAeBinding(
  allocated: StandardGraphTargets,
): TonemapAutoExposureBinding {
  return {
    candidateBuffer: allocated.targets.extraBuffers['auto-exposure-candidate'],
    resolveCandidateBufferId: allocated.targets.extraBufferResolvers['auto-exposure-candidate'],
    candidateTexture: allocated.targets.extras['auto-exposure-candidate-tex'],
  };
}

export function addTonemapPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  dstLdr: KernelGraphTextureHandle,
  useOutputShader: boolean,
  canLoadOutput = false,
  ae?: TonemapAutoExposureBinding,
): Result<void, KernelError> {
  const aeTex = ae?.candidateTexture;
  const aeBuf = aeTex === undefined ? ae?.candidateBuffer : undefined;
  let bg = 0;
  return builder.addRasterPass('standard-tonemap', {
    when: (frame) => !frame.compositeOnly,
    reads: aeTex !== undefined ? [srcHdr, aeTex] : [srcHdr],
    ...(aeBuf !== undefined ? { bufferReads: [aeBuf] } : {}),
    colorAttachments: [
      {
        target: dstLdr,
        ...(canLoadOutput
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: canLoadOutput
          ? (frame) => (frame.camera.scissor !== undefined ? 'load' : 'clear')
          : 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.tonemapUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      if (frame.colorLutTextureId !== 0) b.bindTexture(5, frame.colorLutTextureId);
      if (aeTex !== undefined) {
        res.bindTexture(b, 6, aeTex);
      } else {
        const aeBufId = ae?.resolveCandidateBufferId?.() ?? (0 as BufferId);
        if (aeBufId !== 0) {
          b.bindBuffer(6, aeBufId);
        } else {
          const neutral = res.writeUniform(NEUTRAL_TONEMAP_AE_CANDIDATE_BYTES);
          b.bindUniformSlice(6, neutral.offset, neutral.length);
        }
      }
      bg = b.finish();
    },
    encode(pass, frame) {
      if (canLoadOutput && frame.camera.scissor !== undefined) {
        const s = frame.camera.scissor;
        pass.setScissor(s[0], s[1], s[2], s[3]);
      }
      const shader: ShaderProgramId = useOutputShader
        ? frame.shaders.tonemapOutput
        : frame.shaders.tonemapLdr;
      pass.drawFullscreen(shader, bg as BindingSetId);
    },
  });
}

export function addTonemapLinearLdrPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  dstLinearLdr: KernelGraphTextureHandle,
  ae?: TonemapAutoExposureBinding,
): Result<void, KernelError> {
  const aeTex = ae?.candidateTexture;
  const aeBuf = aeTex === undefined ? ae?.candidateBuffer : undefined;
  let bg = 0;
  return builder.addRasterPass('standard-tonemap-linear-ldr', {
    when: (frame) => !frame.compositeOnly,
    reads: aeTex !== undefined ? [srcHdr, aeTex] : [srcHdr],
    ...(aeBuf !== undefined ? { bufferReads: [aeBuf] } : {}),
    colorAttachments: [
      { target: dstLinearLdr, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.tonemapUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      if (frame.colorLutTextureId !== 0) b.bindTexture(5, frame.colorLutTextureId);
      if (aeTex !== undefined) {
        res.bindTexture(b, 6, aeTex);
      } else {
        const aeBufId = ae?.resolveCandidateBufferId?.() ?? (0 as BufferId);
        if (aeBufId !== 0) {
          b.bindBuffer(6, aeBufId);
        } else {
          const neutral = res.writeUniform(NEUTRAL_TONEMAP_AE_CANDIDATE_BYTES);
          b.bindUniformSlice(6, neutral.offset, neutral.length);
        }
      }
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.tonemapLinearLdr, bg as BindingSetId);
    },
  });
}

export function addFxaaPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
  passName = 'standard-fxaa',
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcLdr],
    colorAttachments: [
      {
        target: dstOutput,
        arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
        mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.fxaaUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.fxaaOutput, bg as BindingSetId);
    },
  });
}

export function addPresentBlitPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
  passName = 'standard-present-copy',
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcLdr],
    colorAttachments: [
      {
        target: dstOutput,
        arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
        mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLdr);
      b.bindSampler(1, frame.postSampler);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.presentBlitOutput, bg as BindingSetId);
    },
  });
}

function depthFormatHasStencil(format: GPUTextureFormat): boolean {
  return format === 'depth24plus-stencil8' || format === 'depth32float-stencil8';
}

export function addMsaaColorSyncPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcColor: KernelGraphTextureHandle,
  msaaTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass('standard-msaa-color-sync', {
    when: (frame) => !frame.compositeOnly,
    reads: [srcColor],
    colorAttachments: [
      { target: msaaTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      b.bindSampler(1, frame.postSampler);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.presentBlitHdr, bg as BindingSetId);
    },
  });
}

export function addDebugAndUiOverlayPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  debugColorTarget: KernelGraphTextureHandle,
  debugDepth: KernelGraphTextureHandle,
  finalTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  if (topology.hasDebugLines) {
    const dbgScratch = new Float32Array(20);
    const dbgScratchBytes = new Uint8Array(dbgScratch.buffer);
    let dbgBg = 0;
    const hasDepthStencil = depthFormatHasStencil(debugDepth.format);
    const dbgRes = builder.addRasterPass('standard-debug-lines', {
      when: (frame) => !frame.compositeOnly,
      colorAttachments: [{ target: debugColorTarget, loadOp: 'load', storeOp: 'store' }],
      depthAttachment: {
        target: debugDepth,
        loadOp: 'load',
        storeOp: 'store',
        ...(hasDepthStencil
          ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
          : {}),
      },
      prepare(frame, res) {
        dbgScratch.set(frame.camera.viewProj, 0);
        dbgScratch[16] = frame.camera.exposure ?? 1.0;
        const u = res.writeUniform(dbgScratchBytes);
        dbgBg = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
      },
      encode(pass, frame) {
        if (frame.debugLineBuffer === undefined || frame.debugLineVertexCount <= 0) return;
        pass.setShaderPipeline(frame.shaders.debugLines, 0, 2, 1);
        pass.setBindGroup(0, dbgBg as BindingSetId);
        pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, frame.debugLineBuffer);
        pass.draw(frame.debugLineVertexCount, 1, 0, 0);
      },
    });
    if (!dbgRes.ok) return dbgRes;
  }
  if (topology.hasUiOverlay) {
    let uiBg = 0;
    const uiRes = builder.addRasterPass('screen-ui-composite', {
      colorAttachments: [{ target: finalTarget, loadOp: 'load', storeOp: 'store' }],
      prepare(frame, res) {
        if (!frame.uiOverlayActive || frame.uiOverlayTexId === undefined) {
          uiBg = 0;
          return;
        }
        uiBg = res
          .beginBindingSet()
          .bindDynamicTexture(0, frame.uiOverlayTexId)
          .bindSampler(1, frame.postSampler)
          .finish();
      },
      encode(pass, frame) {
        if (uiBg === 0) return;
        pass.drawFullscreen(frame.shaders.uiOverlayOutput, uiBg as BindingSetId);
      },
    });
    if (!uiRes.ok) return uiRes;
  }
  return ok(undefined);
}
