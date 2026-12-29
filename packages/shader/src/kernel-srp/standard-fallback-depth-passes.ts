// WebGL2 / Uniform-fallback depth prepass & shadow-caster preparation and encoding.
// Uses 255-bone SkinUniformTask 16 KiB UBO (0 vertex textures) and alpha-masked fragment discard.

import type { KernelGraphFrameResources, KernelGraphRasterEncoder } from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId } from './kernel-primitives.js';
import {
  FALLBACK_EMPTY_SKIN_UNIFORM_BYTES,
  packSkinUniformTaskBytes,
  SKIN_UNIFORM_TASK_BYTE_LENGTH,
  SKIN_UNIFORM_TASK_MAX_JOINTS,
} from './standard-fallback-uniforms.js';
import type { KernelStandardPipelineFrame, KernelUniformFallbackDraw } from './types.js';
import { fallbackVertexLayoutId, usesSingleWeightVertices } from './uniform-vertex-layout.js';

export const FALLBACK_DEPTH_UBO_FLOATS = 48;
export const FALLBACK_INSTANCE_PAGE_SIZE = 128;

export interface UniformSliceRef {
  readonly offset: number;
  readonly length: number;
}

export interface FallbackSkinSliceCache {
  skinBytes?: Uint8Array;
  skinF32?: Float32Array;
  skinU32?: Uint32Array;
  emptySlice: UniformSliceRef | undefined;
  readonly localByJoints: Map<Float32Array, UniformSliceRef>;
  readonly worldByJoints: Map<Float32Array, UniformSliceRef>;
}

export function createFallbackSkinSliceCache(): FallbackSkinSliceCache {
  return { emptySlice: undefined, localByJoints: new Map(), worldByJoints: new Map() };
}

export function clearFallbackSkinSliceCache(cache: FallbackSkinSliceCache): void {
  cache.emptySlice = undefined;
  cache.localByJoints.clear();
  cache.worldByJoints.clear();
}

export function resolveFallbackSkinUniformSlice(
  res: Pick<KernelGraphFrameResources, 'writeUniform'>,
  draw: KernelUniformFallbackDraw,
  cache: FallbackSkinSliceCache,
): UniformSliceRef | undefined {
  if (draw.skinned !== true) return undefined;
  const joints = draw.skinJoints;
  if (joints === undefined || joints.length < 16) {
    cache.emptySlice ??= res.writeUniform(FALLBACK_EMPTY_SKIN_UNIFORM_BYTES);
    return cache.emptySlice;
  }
  const inLocal = draw.skinInLocalSpace === true;
  const table = inLocal ? cache.localByJoints : cache.worldByJoints;
  const hit = table.get(joints);
  if (hit !== undefined) return hit;
  if (cache.skinBytes === undefined) {
    const bytes = new Uint8Array(SKIN_UNIFORM_TASK_BYTE_LENGTH);
    cache.skinBytes = bytes;
    cache.skinF32 = new Float32Array(
      bytes.buffer,
      bytes.byteOffset,
      SKIN_UNIFORM_TASK_MAX_JOINTS * 16,
    );
    cache.skinU32 = new Uint32Array(
      bytes.buffer,
      bytes.byteOffset + SKIN_UNIFORM_TASK_MAX_JOINTS * 64,
      4,
    );
  }
  const slice = res.writeUniform(
    packSkinUniformTaskBytes(cache.skinBytes, joints, inLocal, cache.skinF32, cache.skinU32),
  );
  table.set(joints, slice);
  return slice;
}

export function packFallbackMaterialFlags(draw: KernelUniformFallbackDraw): number {
  let flags = 0;
  if (draw.transparent === true) flags |= 1;
  if (draw.masked === true) flags |= 2;
  if (draw.normalTexId !== undefined && draw.hasBumpMap !== true) flags |= 4;
  if (draw.alphaHash === true) flags |= 256;
  if (draw.hasBumpMap === true) flags |= 16384;
  if (draw.unlit === true) flags |= 8;
  if (draw.flipYBaseColor === true) flags |= 16;
  if (draw.vertexColors === true) flags |= 32;
  if (draw.fog === false) flags |= 64;
  if (draw.flatShading === true) flags |= 128;
  if (draw.premultipliedAlpha === true || draw.blendMode === 'premultiplied') flags |= 1024;
  if (draw.mirroredFrontFace === true) flags |= 4096;
  if (draw.additive === true || draw.blendMode === 'additive') flags |= 8192;
  if (draw.hasAlphaTexture === true) {
    flags |= 32768;
    flags |= ((draw.alphaTextureChannel ?? 3) & 3) << 16;
  }
  if (draw.toneMapped === false) flags |= 262144;
  return flags;
}

export function packFallbackUvTransform(
  out: Float32Array,
  draw: KernelUniformFallbackDraw,
  baseOffset = 32,
): void {
  const uv = draw.uvTransform;
  if (uv !== undefined) {
    out[baseOffset] = uv[0];
    out[baseOffset + 1] = uv[1];
    out[baseOffset + 2] = uv[2];
    out[baseOffset + 3] = uv[3];
    out[baseOffset + 4] = uv[4];
    out[baseOffset + 5] = uv[5];
    return;
  }
  out[baseOffset] = 1;
  out[baseOffset + 1] = 0;
  out[baseOffset + 2] = 0;
  out[baseOffset + 3] = 1;
  out[baseOffset + 4] = 0;
  out[baseOffset + 5] = 0;
}

export interface PreparedFallbackDepthBatch {
  readonly singleWeightShader?: ShaderProgramId | undefined;
  readonly draw: KernelUniformFallbackDraw;
  readonly binding: BindingSetId;
  readonly instanceCount: number;
  readonly instanced: boolean;
}

export interface FallbackDepthPageScratch {
  f32?: Float32Array;
  bytes?: Uint8Array;
  skinCache?: FallbackSkinSliceCache;
  slice?: KernelUniformFallbackDraw[];
  visited?: Uint8Array;
}

function isFallbackDepthInstancingEligible(draw: KernelUniformFallbackDraw): boolean {
  return (
    draw.skinned !== true &&
    draw.masked !== true &&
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

function computeShadowCasterOrthoWorldTexel(vp: Float32Array, shadowTileDim: number): number {
  const isOrtho =
    Math.abs(vp[3] ?? 0) < 1e-5 &&
    Math.abs(vp[7] ?? 0) < 1e-5 &&
    Math.abs(vp[11] ?? 0) < 1e-5 &&
    Math.abs((vp[15] ?? 0) - 1) < 1e-3;
  if (!isOrtho) return 0;
  const x = vp[0] ?? 0;
  const y = vp[4] ?? 0;
  const z = vp[8] ?? 0;
  const sx = Math.sqrt(x * x + y * y + z * z);
  return sx > 1e-6 ? 2 / sx / Math.max(1, shadowTileDim) : 0;
}

function computeShadowCasterOrthoDepthSpan(vp: Float32Array): number {
  const isOrtho =
    Math.abs(vp[3] ?? 0) < 1e-5 &&
    Math.abs(vp[7] ?? 0) < 1e-5 &&
    Math.abs(vp[11] ?? 0) < 1e-5 &&
    Math.abs((vp[15] ?? 0) - 1) < 1e-3;
  if (!isOrtho) return 0;
  const zx = vp[2] ?? 0;
  const zy = vp[6] ?? 0;
  const zz = vp[10] ?? 0;
  const sz = Math.sqrt(zx * zx + zy * zy + zz * zz);
  return sz > 1e-6 ? 1 / sz : 0;
}

function shouldSkipFallbackDepthDraw(
  candidate: KernelUniformFallbackDraw,
  shadowCasterOnly: boolean,
  cullMask: number,
): boolean {
  if (candidate.transparent || candidate.depthWrite === false) return true;
  if (shadowCasterOnly && candidate.castShadow === false) return true;
  if (candidate.layerMask !== undefined && (candidate.layerMask & cullMask) === 0) return true;
  const cutoff = candidate.alphaCutoff ?? 0;
  if (
    (candidate.masked === true || cutoff > 0) &&
    candidate.baseColorTexId === undefined &&
    candidate.baseColor[3] * (candidate.tint?.[3] ?? 1) < (cutoff > 0 ? cutoff : 0.5)
  ) {
    return true;
  }
  return false;
}

function packFallbackDepthDrawUniform(
  scratchF32: Float32Array,
  draw: KernelUniformFallbackDraw,
  vp: Float32Array,
  casterWorldTexel: number,
  casterDepthSpan: number,
): void {
  scratchF32.set(draw.worldMatrix, 0);
  scratchF32.set(vp, 16);
  scratchF32[32] = 0;
  scratchF32[33] = draw.skinInLocalSpace === true ? 1 : 0;
  scratchF32[34] = casterWorldTexel;
  scratchF32[35] = casterDepthSpan;
  if (scratchF32.length >= FALLBACK_DEPTH_UBO_FLOATS) {
    packFallbackUvTransform(scratchF32, draw, 36);
    scratchF32[42] = draw.baseColor[3] * (draw.tint?.[3] ?? 1);
    scratchF32[43] = draw.alphaCutoff ?? 0.5;
    scratchF32[44] = packFallbackMaterialFlags(draw);
    scratchF32[45] = 0;
    scratchF32[46] = 0;
    scratchF32[47] = 0;
  }
}

function emitInstancedFallbackDepthGroups(
  slice: readonly KernelUniformFallbackDraw[],
  sliceLen: number,
  res: KernelGraphFrameResources,
  vp: Float32Array,
  casterWorldTexel: number,
  casterDepthSpan: number,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
  pageScratchRef: FallbackDepthPageScratch,
  outBatches: PreparedFallbackDepthBatch[],
): void {
  let visited = pageScratchRef.visited;
  if (visited === undefined) {
    visited = new Uint8Array(FALLBACK_INSTANCE_PAGE_SIZE);
    pageScratchRef.visited = visited;
  }
  visited.fill(0, 0, sliceLen);
  for (let si = 0; si < sliceLen; si++) {
    if (visited[si] !== 0) continue;
    const rep = slice[si] as KernelUniformFallbackDraw;
    visited[si] = 1;
    let groupCount = 1;
    for (let sj = si + 1; sj < sliceLen; sj++) {
      if (visited[sj] !== 0) continue;
      const cand = slice[sj] as KernelUniformFallbackDraw;
      if (!canBatchFallbackDepthDraws(rep, cand)) continue;
      if (groupCount === 1) {
        pageScratchRef.f32 ??= new Float32Array(FALLBACK_INSTANCE_PAGE_SIZE * 16);
        pageScratchRef.bytes ??= new Uint8Array(pageScratchRef.f32.buffer);
        pageScratchRef.f32.set(rep.worldMatrix, 0);
      }
      pageScratchRef.f32?.set(cand.worldMatrix, groupCount * 16);
      groupCount += 1;
      visited[sj] = 1;
    }
    packFallbackDepthDrawUniform(scratchF32, rep, vp, casterWorldTexel, casterDepthSpan);
    const u = res.writeUniform(scratchBytes);
    const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
    if (groupCount > 1) {
      const pageSlice = res.writeUniform(pageScratchRef.bytes as Uint8Array);
      b.bindUniformSlice(1, pageSlice.offset, pageSlice.length);
      outBatches.push({
        draw: rep,
        binding: b.finish(),
        instanceCount: groupCount,
        instanced: true,
      });
    } else {
      outBatches.push({ draw: rep, binding: b.finish(), instanceCount: 1, instanced: false });
    }
  }
}

function singleWeightDepthShader(
  shaders: KernelStandardPipelineFrame['shaders'],
  shadow: boolean,
  masked: boolean,
) {
  const id = shadow
    ? masked
      ? shaders.fallbackShadowMaskedSingleWeight
      : shaders.fallbackShadowSingleWeight
    : masked
      ? shaders.fallbackPrepassMaskedSingleWeight
      : shaders.fallbackPrepassSingleWeight;
  return id ?? (0 as ShaderProgramId);
}

function buildSingleFallbackDepthBatch(
  shadow: boolean,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  draw: KernelUniformFallbackDraw,
  vp: Float32Array,
  casterWorldTexel: number,
  casterDepthSpan: number,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
  pageScratchRef: FallbackDepthPageScratch,
): PreparedFallbackDepthBatch {
  packFallbackDepthDrawUniform(scratchF32, draw, vp, casterWorldTexel, casterDepthSpan);
  const u = res.writeUniform(scratchBytes);
  const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
  if (draw.skinned === true) {
    pageScratchRef.skinCache ??= createFallbackSkinSliceCache();
    const skinSlice = resolveFallbackSkinUniformSlice(res, draw, pageScratchRef.skinCache);
    if (skinSlice !== undefined) {
      b.bindUniformSlice(1, skinSlice.offset, skinSlice.length);
    }
  }
  if (draw.masked === true) {
    const whiteTex = frame.defaultWhiteTexture;
    b.bindTexture(2, draw.baseColorTexId ?? whiteTex);
    b.bindSampler(3, draw.samplerId ?? frame.defaultMaterialSampler);
    b.bindTexture(4, draw.occlusionTexId ?? whiteTex);
  }
  const singleWeightShader = usesSingleWeightVertices(draw)
    ? singleWeightDepthShader(frame.shaders, shadow, draw.masked === true)
    : undefined;
  return { draw, binding: b.finish(), instanceCount: 1, instanced: false, singleWeightShader };
}

export function prepareFallbackDepthDraws(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  vp: Float32Array | undefined,
  shadowCasterOnly: boolean,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
  outBatches: PreparedFallbackDepthBatch[],
  instancedShaderAvailable: boolean,
  pageScratchRef: FallbackDepthPageScratch,
): void {
  outBatches.length = 0;
  if (frame.supportsScene4Bgl || vp === undefined) return;
  if (pageScratchRef.skinCache !== undefined) {
    clearFallbackSkinSliceCache(pageScratchRef.skinCache);
  }
  let casterWorldTexel = 0;
  let casterDepthSpan = 0;
  if (shadowCasterOnly) {
    casterWorldTexel = computeShadowCasterOrthoWorldTexel(vp, frame.shadowTileDim);
    casterDepthSpan = computeShadowCasterOrthoDepthSpan(vp);
  }
  const cullMask = shadowCasterOnly ? 0xffff_ffff : (frame.camera?.cullMask ?? 0xffff_ffff);
  const draws = frame.fallbackDraws;
  const total = draws.length;
  let di = 0;
  while (di < total) {
    const draw = draws[di] as KernelUniformFallbackDraw;
    if (shouldSkipFallbackDepthDraw(draw, shadowCasterOnly, cullMask)) {
      di += 1;
      continue;
    }
    if (instancedShaderAvailable && isFallbackDepthInstancingEligible(draw)) {
      let slice = pageScratchRef.slice;
      if (slice === undefined) {
        slice = [];
        pageScratchRef.slice = slice;
      }
      let sliceLen = 0;
      let cursor = di;
      while (sliceLen < FALLBACK_INSTANCE_PAGE_SIZE && cursor < total) {
        const candidate = draws[cursor] as KernelUniformFallbackDraw;
        if (shouldSkipFallbackDepthDraw(candidate, shadowCasterOnly, cullMask)) {
          cursor += 1;
          continue;
        }
        if (!isFallbackDepthInstancingEligible(candidate)) break;
        slice[sliceLen++] = candidate;
        cursor += 1;
      }
      if (sliceLen > 1) {
        emitInstancedFallbackDepthGroups(
          slice,
          sliceLen,
          res,
          vp,
          casterWorldTexel,
          casterDepthSpan,
          scratchF32,
          scratchBytes,
          pageScratchRef,
          outBatches,
        );
        slice.length = 0;
        di = cursor;
        continue;
      }
      slice.length = 0;
    }
    outBatches.push(
      buildSingleFallbackDepthBatch(
        shadowCasterOnly,
        frame,
        res,
        draw,
        vp,
        casterWorldTexel,
        casterDepthSpan,
        scratchF32,
        scratchBytes,
        pageScratchRef,
      ),
    );
    di += 1;
  }
}

function selectFallbackDepthShader(
  batch: PreparedFallbackDepthBatch,
  staticShader: ShaderProgramId,
  instancedShader: ShaderProgramId,
  skinnedShader: ShaderProgramId,
  maskedShader?: ShaderProgramId,
  maskedSkinnedShader?: ShaderProgramId,
): ShaderProgramId {
  if (batch.singleWeightShader !== undefined) return batch.singleWeightShader;
  if (batch.instanced) return instancedShader;
  const draw = batch.draw;
  const isMasked = draw.masked === true;
  if (draw.skinned === true) {
    return isMasked && maskedSkinnedShader !== undefined && maskedSkinnedShader !== 0
      ? maskedSkinnedShader
      : skinnedShader;
  }
  return isMasked && maskedShader !== undefined && maskedShader !== 0 ? maskedShader : staticShader;
}

export function encodeFallbackDepthDraws(
  pass: KernelGraphRasterEncoder,
  batches: readonly PreparedFallbackDepthBatch[],
  staticShader: ShaderProgramId,
  instancedShader: ShaderProgramId,
  skinnedShader: ShaderProgramId,
  maskedShader?: ShaderProgramId,
  maskedSkinnedShader?: ShaderProgramId,
): void {
  let activeShader: ShaderProgramId | undefined;
  let activeStateBits = -1;
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i] as PreparedFallbackDepthBatch;
    const draw = batch.draw;
    const shader = selectFallbackDepthShader(
      batch,
      staticShader,
      instancedShader,
      skinnedShader,
      maskedShader,
      maskedSkinnedShader,
    );
    const cull =
      draw.cullMode === 'none' || draw.doubleSided === true
        ? 0
        : draw.cullMode === 'front'
          ? 2 << 3
          : 1 << 3;
    const stateBits = 1 | cull;
    if (activeShader !== shader || activeStateBits !== stateBits) {
      pass.setShaderPipeline(shader, stateBits, 1, fallbackVertexLayoutId(draw));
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
