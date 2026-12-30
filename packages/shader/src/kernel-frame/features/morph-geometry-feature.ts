// GPU compute morph-target (blend-shape) vertex deformation KernelRenderFeature.
// Consumes canonical `MORPH_GEOMETRY_COMPUTE_WGSL` from `@forgeax/engine-shader`, shares one
// packed base+delta storage buffer per Mesh revision across all morphed entities, and dispatches
// per-entity compute work only when weights actually change (with zero-allocation CPU fallback
// when compute/storage buffers are unavailable, such as WebGL2 or explicit direct-lane parity).

import { MORPH_GEOMETRY_COMPUTE_WGSL } from '../../embedded-wgsl.js';
import type {
  KernelAssetApi,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../pipeline-types.js';

import {
  MORPH_CHANNEL_NORMAL,
  MORPH_CHANNEL_POSITION,
  MORPH_CHANNEL_TANGENT,
} from './feature-contracts.js';

export { MORPH_CHANNEL_NORMAL, MORPH_CHANNEL_POSITION, MORPH_CHANNEL_TANGENT };

const MORPH_WORKGROUP_SIZE = 64;
const MORPH_HEADER_WORDS = 4;
/** Entries unseen for this many consecutive frame epochs release their GPU buffers. */
const MORPH_RETIRE_AFTER_EPOCHS = 8;

const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_VERTEX = 0x0020;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;

export interface MorphGeometryChannel {
  readonly key: 'position' | 'normal' | 'tangent';
  /** Canonical channel bit (`1` = position, `2` = normal, `4` = tangent). */
  readonly bit: number;
  /** Word (f32) offset inside the interleaved output vertex buffer. */
  readonly offset: number;
  /** Component count (`3` for position/normal, `4` for tangent). */
  readonly components: 3 | 4;
}

export interface MorphGeometryTargetInput {
  readonly position?: Float32Array | undefined;
  readonly normal?: Float32Array | undefined;
  readonly tangent?: Float32Array | undefined;
}

export interface MorphGeometrySourceDesc {
  readonly vertexCount: number;
  /** Interleaved output vertex stride in f32 words (e.g. 12 rigid, 20 skinned). */
  readonly strideWords: number;
  /** Seeded base interleaved vertex buffer (`length >= vertexCount * strideWords`). */
  readonly baseVertices: Float32Array;
  /** Base local-space AABB `[minX, minY, minZ, maxX, maxY, maxZ]`. */
  readonly baseAabb: readonly [number, number, number, number, number, number];
  /** Active morph channels sorted by canonical bit order (position, normal, tangent). */
  readonly channels: readonly MorphGeometryChannel[];
  /** Per-target delta arrays matching `vertexCount`. */
  readonly targets: readonly MorphGeometryTargetInput[];
}

export interface MorphGeometryStats {
  /** Compact weight header rows written to GPU compute params buffers. */
  weightUploads: number;
  /** Per-Mesh shared base+delta storage buffers uploaded to GPU. */
  sourceUploads: number;
  /** Per-entity output vertex buffers created and seeded from base vertices. */
  outputsCreated: number;
  /** Compute dispatches encoded for deformed entities. */
  dispatches: number;
  /** In-place CPU deformations written to entity vertex buffers (WebGL2 / direct lane). */
  cpuDeformations: number;
  /** Entities retired after idle epochs or explicit removal. */
  retiredEntries: number;
}

export interface MorphGeometryEntityResult {
  readonly outputBuffer: BufferId;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly dirty: boolean;
  readonly boundsChanged: boolean;
  readonly usedCompute: boolean;
}

export interface MorphGeometryKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** True when the active backend supports compute + storage buffers (default true). */
  readonly supportsCompute?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface MorphGeometryKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly stats: Readonly<MorphGeometryStats>;
  readonly activeCount: number;
  readonly sourceCount: number;
  readonly pendingCount: number;
  /**
   * Resolves or updates a morphed entity's deformed vertex buffer.
   * Returns `undefined` when the source has no morphable channels/targets or allocation fails.
   */
  resolveEntity(
    entityKey: number,
    sourceKey: string,
    getSourceDesc: () => MorphGeometrySourceDesc | undefined,
    weights: ArrayLike<number>,
    targetCount: number,
    forceCpu?: boolean,
  ): MorphGeometryEntityResult | undefined;
  /** Immediately releases one entity's morph buffers and decrements shared source holders. */
  removeEntity(entityKey: number): void;
  /** Advances the retirement epoch and releases entities unseen past the idle horizon. */
  advanceEpoch(): void;
  /** Reclaims idle buffers and shrinks CPU fallback scratch (wired into `trimPoolTextures()`). */
  trim(): void;
  /** Resets GPU handles after device loss so next frame recreates pipelines and buffers cleanly. */
  resetForRecovery(): void;
  setEnabled(enabled: boolean): void;
  dispose(): void;
}

const nextF32Buf = new ArrayBuffer(4);
const nextF32View = new Float32Array(nextF32Buf);
const nextU32View = new Uint32Array(nextF32Buf);

function nextFloat32(value: number, step: -1 | 1): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) {
    nextU32View[0] = step > 0 ? 1 : 0x8000_0001;
    return nextF32View[0] as number;
  }
  nextF32View[0] = value;
  const bits = nextU32View[0] as number;
  const isNeg = (bits & 0x8000_0000) !== 0;
  const delta = isNeg ? -step : step;
  nextU32View[0] = (bits + delta) >>> 0;
  return nextF32View[0] as number;
}

function roundOutwardF32(value: number, isMin: boolean): number {
  const rounded = Math.fround(value);
  if (isMin) return rounded > value ? nextFloat32(rounded, -1) : rounded;
  return rounded < value ? nextFloat32(rounded, 1) : rounded;
}

const aabbScratchF64 = new Float64Array(6);

/**
 * Computes a conservative local-space AABB enclosing every weighted morph target delta,
 * including negative weights, rounded outward to IEEE-754 float32 bounds.
 */
export function computeMorphLocalAabb(
  baseAabb: ArrayLike<number>,
  targets: readonly Pick<MorphGeometryTargetInput, 'position'>[],
  weights: ArrayLike<number>,
  targetCount = targets.length,
  outAabb?: Float32Array,
): Float32Array {
  for (let axis = 0; axis < 6; axis++) {
    aabbScratchF64[axis] = Number(baseAabb[axis] ?? 0);
  }
  const count = Math.min(targetCount, targets.length, weights.length);
  for (let t = 0; t < count; t++) {
    const w = Number(weights[t] ?? 0);
    const deltas = targets[t]?.position;
    if (!Number.isFinite(w) || w === 0 || deltas === undefined) continue;
    for (let axis = 0; axis < 3; axis++) {
      let low = 0;
      let high = 0;
      for (let at = axis; at < deltas.length; at += 3) {
        const d = (deltas[at] as number) * w;
        if (d < low) low = d;
        else if (d > high) high = d;
      }
      aabbScratchF64[axis] = (aabbScratchF64[axis] as number) + low;
      aabbScratchF64[axis + 3] = (aabbScratchF64[axis + 3] as number) + high;
    }
  }
  const result = outAabb ?? new Float32Array(6);
  for (let axis = 0; axis < 6; axis++) {
    result[axis] = roundOutwardF32(aabbScratchF64[axis] as number, axis < 3);
  }
  return result;
}

function computeTargetPosDeltaBounds(targets: readonly MorphGeometryTargetInput[]): Float32Array {
  const bounds = new Float32Array(targets.length * 6);
  for (let t = 0; t < targets.length; t++) {
    const deltas = targets[t]?.position;
    if (deltas === undefined || deltas.length < 3) continue;
    let minX = 0;
    let minY = 0;
    let minZ = 0;
    let maxX = 0;
    let maxY = 0;
    let maxZ = 0;
    for (let i = 0; i + 2 < deltas.length; i += 3) {
      const x = deltas[i] as number;
      const y = deltas[i + 1] as number;
      const z = deltas[i + 2] as number;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const off = t * 6;
    bounds[off] = minX;
    bounds[off + 1] = minY;
    bounds[off + 2] = minZ;
    bounds[off + 3] = maxX;
    bounds[off + 4] = maxY;
    bounds[off + 5] = maxZ;
  }
  return bounds;
}

function updateEntityBoundsFromPrecomputed(
  baseAabb: readonly [number, number, number, number, number, number],
  targetPosBounds: Float32Array,
  weights: Float32Array,
  targetCount: number,
  outMin: [number, number, number],
  outMax: [number, number, number],
): boolean {
  let minX = baseAabb[0];
  let minY = baseAabb[1];
  let minZ = baseAabb[2];
  let maxX = baseAabb[3];
  let maxY = baseAabb[4];
  let maxZ = baseAabb[5];
  for (let t = 0; t < targetCount; t++) {
    const w = weights[t] as number;
    if (w === 0 || !Number.isFinite(w)) continue;
    const off = t * 6;
    const tMinX = targetPosBounds[off] as number;
    const tMinY = targetPosBounds[off + 1] as number;
    const tMinZ = targetPosBounds[off + 2] as number;
    const tMaxX = targetPosBounds[off + 3] as number;
    const tMaxY = targetPosBounds[off + 4] as number;
    const tMaxZ = targetPosBounds[off + 5] as number;
    if (w > 0) {
      minX += tMinX * w;
      minY += tMinY * w;
      minZ += tMinZ * w;
      maxX += tMaxX * w;
      maxY += tMaxY * w;
      maxZ += tMaxZ * w;
    } else {
      minX += tMaxX * w;
      minY += tMaxY * w;
      minZ += tMaxZ * w;
      maxX += tMinX * w;
      maxY += tMinY * w;
      maxZ += tMinZ * w;
    }
  }
  const nMinX = roundOutwardF32(minX, true);
  const nMinY = roundOutwardF32(minY, true);
  const nMinZ = roundOutwardF32(minZ, true);
  const nMaxX = roundOutwardF32(maxX, false);
  const nMaxY = roundOutwardF32(maxY, false);
  const nMaxZ = roundOutwardF32(maxZ, false);
  const changed =
    outMin[0] !== nMinX ||
    outMin[1] !== nMinY ||
    outMin[2] !== nMinZ ||
    outMax[0] !== nMaxX ||
    outMax[1] !== nMaxY ||
    outMax[2] !== nMaxZ;
  outMin[0] = nMinX;
  outMin[1] = nMinY;
  outMin[2] = nMinZ;
  outMax[0] = nMaxX;
  outMax[1] = nMaxY;
  outMax[2] = nMaxZ;
  return changed;
}

function packSourceChannelsAndDeltas(desc: MorphGeometrySourceDesc): {
  readonly packed: Float32Array;
  readonly inputStride: number;
  readonly channelMask: number;
} {
  const { vertexCount, strideWords, baseVertices, channels, targets } = desc;
  let channelMask = 0;
  let inputStride = 0;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c] as MorphGeometryChannel;
    channelMask |= ch.bit;
    inputStride += ch.components;
  }
  const sliceFloats = vertexCount * inputStride;
  const packed = new Float32Array((targets.length + 1) * sliceFloats);
  // Slice 0: base attribute lanes copied from interleaved base vertices.
  for (let v = 0; v < vertexCount; v++) {
    const vBaseOut = v * inputStride;
    const vBaseIn = v * strideWords;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c] as MorphGeometryChannel;
      const dstOff = vBaseOut + c * 3;
      const srcOff = vBaseIn + ch.offset;
      for (let lane = 0; lane < ch.components; lane++) {
        packed[dstOff + lane] = baseVertices[srcOff + lane] ?? 0;
      }
    }
  }
  // Slices 1..targets.length: target-major, vertex-major, channel-packed deltas.
  for (let t = 0; t < targets.length; t++) {
    const target = targets[t] as MorphGeometryTargetInput;
    const tBase = (t + 1) * sliceFloats;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c] as MorphGeometryChannel;
      const deltaArr = target[ch.key];
      if (deltaArr === undefined) continue;
      // Tangent deltas in glTF/MeshAsset may provide 3 components (xyz) or 4 (xyzw).
      // When 3 components are authored, lane 3 stays 0 so tangent.w handedness is preserved.
      const srcComps =
        ch.components === 4 && deltaArr.length === vertexCount * 3 ? 3 : ch.components;
      for (let v = 0; v < vertexCount; v++) {
        const dstOff = tBase + v * inputStride + c * 3;
        const srcOff = v * srcComps;
        for (let lane = 0; lane < srcComps; lane++) {
          packed[dstOff + lane] = deltaArr[srcOff + lane] ?? 0;
        }
      }
    }
  }
  return { packed, inputStride, channelMask };
}

interface MorphSourceRecord {
  readonly key: string;
  readonly vertexCount: number;
  readonly strideWords: number;
  readonly targetCount: number;
  readonly channels: readonly MorphGeometryChannel[];
  readonly channelMask: number;
  readonly inputStride: number;
  readonly baseAabb: readonly [number, number, number, number, number, number];
  readonly baseVertices: Float32Array;
  readonly packedSource: Float32Array;
  readonly targetPosBounds: Float32Array;
  gpuBuffer: BufferId | undefined;
  holders: number;
}

interface MorphEntityRecord {
  readonly entityKey: number;
  readonly source: MorphSourceRecord;
  readonly outputBuffer: BufferId;
  paramsBuffer: BufferId | undefined;
  readonly paramsU32: Uint32Array;
  readonly paramsF32: Float32Array;
  readonly paramsBytes: Uint8Array;
  readonly weights: Float32Array;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
  seenEpoch: number;
  lastCpuLane: boolean;
}

function weightsMatch(stored: Float32Array, next: ArrayLike<number>, targetCount: number): boolean {
  if (stored.length < targetCount) return false;
  for (let i = 0; i < targetCount; i++) {
    const w = Number(next[i] ?? 0);
    const norm = Number.isFinite(w) ? w : 0;
    if (stored[i] !== norm) return false;
  }
  return true;
}

export function createMorphGeometryKernelFeature(
  assets: KernelAssetApi,
  options: MorphGeometryKernelFeatureOptions = {},
): Result<MorphGeometryKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.morph-geometry';
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-shadow';
  const supportsCompute = options.supportsCompute !== false;
  let enabled = options.enabled ?? true;

  let computeShader: ShaderProgramId | 0 = 0;
  let computeUnavailable = !supportsCompute;
  const sources = new Map<string, MorphSourceRecord>();
  const entries = new Map<number, MorphEntityRecord>();
  const pendingCompute = new Set<MorphEntityRecord>();
  let epoch = 0;
  let touchedThisEpoch = 0;

  let cpuScratchF32 = new Float32Array(0);
  let cpuScratchBytes = new Uint8Array(cpuScratchF32.buffer);
  let dispatchBgs = new Int32Array(32);
  let dispatchGroups = new Int32Array(32);
  let dispatchCount = 0;

  const stats: MorphGeometryStats = {
    weightUploads: 0,
    sourceUploads: 0,
    outputsCreated: 0,
    dispatches: 0,
    cpuDeformations: 0,
    retiredEntries: 0,
  };

  const ensureComputeShader = (): ShaderProgramId | 0 => {
    if (computeShader !== 0) return computeShader;
    if (computeUnavailable) return 0;
    const res = assets.registerShaderProgram({
      code: MORPH_GEOMETRY_COMPUTE_WGSL,
      computeEntryPoint: 'morphPositions',
      layoutFamilyId: 0,
      label: `${name}.compute`,
    });
    if (!res.ok) {
      computeUnavailable = true;
      return 0;
    }
    computeShader = res.value;
    return computeShader;
  };

  const ensureSourceGpuBuffer = (source: MorphSourceRecord): BufferId | undefined => {
    if (source.gpuBuffer !== undefined) return source.gpuBuffer;
    const bytes = new Uint8Array(
      source.packedSource.buffer,
      source.packedSource.byteOffset,
      source.packedSource.byteLength,
    );
    const created = assets.createBuffer(
      {
        size: Math.max(4, Math.ceil(bytes.byteLength / 4) * 4),
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
        label: `${name}.source`,
      },
      bytes,
    );
    if (!created.ok) return undefined;
    source.gpuBuffer = created.value;
    stats.sourceUploads += 1;
    return source.gpuBuffer;
  };

  const ensureEntityParamsBuffer = (entry: MorphEntityRecord): BufferId | undefined => {
    if (entry.paramsBuffer !== undefined) return entry.paramsBuffer;
    const created = assets.createBuffer(
      {
        size: Math.max(4, entry.paramsBytes.byteLength),
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
        label: `${name}.params`,
      },
      entry.paramsBytes,
    );
    if (!created.ok) return undefined;
    entry.paramsBuffer = created.value;
    return entry.paramsBuffer;
  };

  const releaseSource = (source: MorphSourceRecord): void => {
    source.holders -= 1;
    if (source.holders > 0) return;
    sources.delete(source.key);
    if (source.gpuBuffer !== undefined) {
      assets.destroyBuffer(source.gpuBuffer);
      source.gpuBuffer = undefined;
    }
  };

  const releaseEntity = (entityKey: number, entry: MorphEntityRecord): void => {
    entries.delete(entityKey);
    pendingCompute.delete(entry);
    assets.destroyBuffer(entry.outputBuffer);
    if (entry.paramsBuffer !== undefined) {
      assets.destroyBuffer(entry.paramsBuffer);
      entry.paramsBuffer = undefined;
    }
    releaseSource(entry.source);
    stats.retiredEntries += 1;
  };

  const acquireSource = (
    sourceKey: string,
    getSourceDesc: () => MorphGeometrySourceDesc | undefined,
  ): MorphSourceRecord | undefined => {
    const existing = sources.get(sourceKey);
    if (existing !== undefined) {
      existing.holders += 1;
      return existing;
    }
    const desc = getSourceDesc();
    if (
      desc === undefined ||
      desc.vertexCount <= 0 ||
      desc.strideWords <= 0 ||
      desc.channels.length === 0 ||
      desc.targets.length === 0 ||
      desc.baseVertices.length < desc.vertexCount * desc.strideWords
    ) {
      return undefined;
    }
    const { packed, inputStride, channelMask } = packSourceChannelsAndDeltas(desc);
    const targetPosBounds = computeTargetPosDeltaBounds(desc.targets);
    const record: MorphSourceRecord = {
      key: sourceKey,
      vertexCount: desc.vertexCount,
      strideWords: desc.strideWords,
      targetCount: desc.targets.length,
      channels: desc.channels,
      channelMask,
      inputStride,
      baseAabb: desc.baseAabb,
      baseVertices: desc.baseVertices,
      packedSource: packed,
      targetPosBounds,
      gpuBuffer: undefined,
      holders: 1,
    };
    sources.set(sourceKey, record);
    return record;
  };

  const createEntityEntry = (
    entityKey: number,
    sourceKey: string,
    getSourceDesc: () => MorphGeometrySourceDesc | undefined,
  ): MorphEntityRecord | undefined => {
    const source = acquireSource(sourceKey, getSourceDesc);
    if (source === undefined) return undefined;
    const vertexFloats = source.vertexCount * source.strideWords;
    const baseSlice =
      source.baseVertices.length === vertexFloats
        ? source.baseVertices
        : source.baseVertices.subarray(0, vertexFloats);
    const baseBytes = new Uint8Array(baseSlice.buffer, baseSlice.byteOffset, baseSlice.byteLength);
    const usage =
      GPU_BUFFER_USAGE_VERTEX |
      GPU_BUFFER_USAGE_COPY_DST |
      (supportsCompute ? GPU_BUFFER_USAGE_STORAGE : 0);
    const outRes = assets.createBuffer(
      {
        size: Math.max(4, Math.ceil(baseBytes.byteLength / 4) * 4),
        usage,
        label: `${name}.vbo`,
      },
      baseBytes,
    );
    if (!outRes.ok) {
      releaseSource(source);
      return undefined;
    }
    stats.outputsCreated += 1;

    const paramWords = MORPH_HEADER_WORDS + source.channels.length + source.targetCount;
    const paramsU32 = new Uint32Array(paramWords);
    const paramsF32 = new Float32Array(paramsU32.buffer);
    const paramsBytes = new Uint8Array(paramsU32.buffer);
    paramsU32[0] = source.vertexCount >>> 0;
    paramsU32[1] = source.strideWords >>> 0;
    paramsU32[2] = source.targetCount >>> 0;
    paramsU32[3] = source.channelMask >>> 0;
    for (let c = 0; c < source.channels.length; c++) {
      paramsU32[MORPH_HEADER_WORDS + c] = (source.channels[c] as MorphGeometryChannel).offset >>> 0;
    }

    return {
      entityKey,
      source,
      outputBuffer: outRes.value,
      paramsBuffer: undefined,
      paramsU32,
      paramsF32,
      paramsBytes,
      weights: new Float32Array(source.targetCount),
      boundsMin: [source.baseAabb[0], source.baseAabb[1], source.baseAabb[2]],
      boundsMax: [source.baseAabb[3], source.baseAabb[4], source.baseAabb[5]],
      seenEpoch: -1,
      lastCpuLane: !supportsCompute,
    };
  };

  const evaluateCpuFallback = (entry: MorphEntityRecord): void => {
    pendingCompute.delete(entry);
    const { source, weights } = entry;
    const totalFloats = source.vertexCount * source.strideWords;
    if (cpuScratchF32.length < totalFloats) {
      cpuScratchF32 = new Float32Array(totalFloats);
      cpuScratchBytes = new Uint8Array(cpuScratchF32.buffer);
    }
    cpuScratchF32.set(source.baseVertices.subarray(0, totalFloats), 0);
    const { vertexCount, strideWords, targetCount, channels, inputStride, packedSource } = source;
    const sliceFloats = vertexCount * inputStride;
    for (let v = 0; v < vertexCount; v++) {
      const vIn = v * inputStride;
      const vOut = v * strideWords;
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c] as MorphGeometryChannel;
        const cIn = vIn + c * 3;
        const cOut = vOut + ch.offset;
        for (let lane = 0; lane < ch.components; lane++) {
          const start = cIn + lane;
          let value = packedSource[start] as number;
          for (let t = 0; t < targetCount; t++) {
            const w = weights[t] as number;
            if (w !== 0) {
              value += w * (packedSource[(t + 1) * sliceFloats + start] as number);
            }
          }
          cpuScratchF32[cOut + lane] = value;
        }
      }
    }
    assets.writeBuffer(entry.outputBuffer, 0, cpuScratchBytes.subarray(0, totalFloats * 4));
    stats.cpuDeformations += 1;
  };

  const stageEntryDeformation = (entry: MorphEntityRecord, forceCpu: boolean): boolean => {
    const useCompute = !forceCpu && !computeUnavailable && ensureComputeShader() !== 0;
    if (useCompute) {
      const srcBuf = ensureSourceGpuBuffer(entry.source);
      const weightOffset = MORPH_HEADER_WORDS + entry.source.channels.length;
      for (let t = 0; t < entry.source.targetCount; t++) {
        entry.paramsF32[weightOffset + t] = entry.weights[t] as number;
      }
      const hadParams = entry.paramsBuffer !== undefined;
      const paramsBuf = ensureEntityParamsBuffer(entry);
      if (srcBuf !== undefined && paramsBuf !== undefined) {
        if (hadParams) {
          assets.writeBuffer(paramsBuf, 0, entry.paramsBytes);
        }
        stats.weightUploads += 1;
        pendingCompute.add(entry);
        entry.lastCpuLane = false;
        return true;
      }
    }
    evaluateCpuFallback(entry);
    entry.lastCpuLane = true;
    return false;
  };

  const retireStale = (horizon: number): void => {
    for (const [key, entry] of entries) {
      if (entry.seenEpoch < horizon) {
        releaseEntity(key, entry);
      }
    }
  };

  const advanceEpoch = (): void => {
    if (touchedThisEpoch < entries.size) {
      retireStale(epoch - MORPH_RETIRE_AFTER_EPOCHS);
    }
    epoch += 1;
    touchedThisEpoch = 0;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    get enabled() {
      return enabled;
    },
    install(builder) {
      return builder.addComputePass('morph-geometry', {
        when: () => enabled && pendingCompute.size > 0 && computeShader !== 0,
        prepare(_frame, res) {
          dispatchCount = 0;
          const needed = pendingCompute.size;
          if (needed === 0) return;
          if (dispatchBgs.length < needed) {
            const nextCap = Math.max(needed, dispatchBgs.length * 2);
            dispatchBgs = new Int32Array(nextCap);
            dispatchGroups = new Int32Array(nextCap);
          }
          for (const entry of pendingCompute) {
            const srcBuf = entry.source.gpuBuffer;
            const paramsBuf = entry.paramsBuffer;
            if (srcBuf === undefined || paramsBuf === undefined) continue;
            const b = res.beginBindingSet();
            b.bindBuffer(0, paramsBuf, 0);
            b.bindBuffer(1, srcBuf, 0);
            b.bindBuffer(2, entry.outputBuffer, 0);
            dispatchBgs[dispatchCount] = b.finish();
            dispatchGroups[dispatchCount] = Math.ceil(
              entry.source.vertexCount / MORPH_WORKGROUP_SIZE,
            );
            dispatchCount += 1;
          }
        },
        encode(pass) {
          if (computeShader === 0 || dispatchCount === 0) return;
          for (let i = 0; i < dispatchCount; i++) {
            pass.dispatch(
              computeShader,
              dispatchBgs[i] as BindingSetId,
              0,
              0,
              dispatchGroups[i] as number,
              1,
              1,
            );
          }
          stats.dispatches += dispatchCount;
          pendingCompute.clear();
          dispatchCount = 0;
        },
      });
    },
  };

  return ok({
    feature,
    stats,
    get activeCount() {
      return entries.size;
    },
    get sourceCount() {
      return sources.size;
    },
    get pendingCount() {
      return pendingCompute.size;
    },
    resolveEntity(entityKey, sourceKey, getSourceDesc, weights, targetCount, forceCpu = false) {
      let entry = entries.get(entityKey);
      let isNew = false;
      if (entry !== undefined && entry.source.key !== sourceKey) {
        releaseEntity(entityKey, entry);
        entry = undefined;
      }
      if (entry === undefined) {
        entry = createEntityEntry(entityKey, sourceKey, getSourceDesc);
        if (entry === undefined) return undefined;
        entries.set(entityKey, entry);
        isNew = true;
      }
      const effectiveTargets = Math.min(targetCount, entry.source.targetCount);
      if (effectiveTargets <= 0) return undefined;

      if (entry.seenEpoch !== epoch) {
        entry.seenEpoch = epoch;
        touchedThisEpoch += 1;
      }

      const wantCpu = forceCpu || computeUnavailable;
      const changed =
        isNew ||
        entry.lastCpuLane !== wantCpu ||
        !weightsMatch(entry.weights, weights, effectiveTargets);
      if (!changed) {
        return {
          outputBuffer: entry.outputBuffer,
          boundsMin: entry.boundsMin,
          boundsMax: entry.boundsMax,
          dirty: false,
          boundsChanged: false,
          usedCompute: !entry.lastCpuLane,
        };
      }

      for (let t = 0; t < entry.source.targetCount; t++) {
        const w = t < effectiveTargets ? Number(weights[t] ?? 0) : 0;
        entry.weights[t] = Number.isFinite(w) ? w : 0;
      }
      const boundsChanged = updateEntityBoundsFromPrecomputed(
        entry.source.baseAabb,
        entry.source.targetPosBounds,
        entry.weights,
        entry.source.targetCount,
        entry.boundsMin,
        entry.boundsMax,
      );
      const usedCompute = stageEntryDeformation(entry, forceCpu);
      return {
        outputBuffer: entry.outputBuffer,
        boundsMin: entry.boundsMin,
        boundsMax: entry.boundsMax,
        dirty: true,
        boundsChanged,
        usedCompute,
      };
    },
    removeEntity(entityKey) {
      const entry = entries.get(entityKey);
      if (entry !== undefined) {
        releaseEntity(entityKey, entry);
      }
    },
    advanceEpoch,
    trim() {
      // Immediately release any entry not touched in the current epoch and shrink CPU scratch.
      retireStale(epoch);
      if (cpuScratchF32.length > 0) {
        cpuScratchF32 = new Float32Array(0);
        cpuScratchBytes = new Uint8Array(cpuScratchF32.buffer);
      }
    },
    resetForRecovery() {
      entries.clear();
      sources.clear();
      pendingCompute.clear();
      computeShader = 0;
      computeUnavailable = !supportsCompute;
      touchedThisEpoch = 0;
      dispatchCount = 0;
    },
    setEnabled(next) {
      enabled = next;
    },
    dispose() {
      for (const [key, entry] of [...entries]) {
        releaseEntity(key, entry);
      }
      for (const source of sources.values()) {
        if (source.gpuBuffer !== undefined) {
          assets.destroyBuffer(source.gpuBuffer);
          source.gpuBuffer = undefined;
        }
      }
      sources.clear();
      pendingCompute.clear();
      if (computeShader !== 0) {
        assets.destroyShaderProgram(computeShader);
        computeShader = 0;
      }
      cpuScratchF32 = new Float32Array(0);
      cpuScratchBytes = new Uint8Array(cpuScratchF32.buffer);
      dispatchCount = 0;
    },
  });
}
