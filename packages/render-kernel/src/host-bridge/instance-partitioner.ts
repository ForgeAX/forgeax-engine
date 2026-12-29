import type { RenderObjectId } from '../handles.js';
import {
  INSTANCES_FLAG_HAS_COLORS,
  OBJ_FLAG_RECEIVE_SHADOW,
  type SceneDeltaWriter,
  type UpsertObjectInput,
} from '../scene-delta.js';
import { KernelRowIdAllocator } from './row-id-allocator.js';

/**
 * UE 5.9 `FRandomStream::GetFraction()` deterministic per-instance random generator in `[0, 1)`.
 * Matches `Engine/Source/Runtime/Core/Public/Math/RandomStream.h` (`Seed = Seed * 196314165 + 907633515`,
 * 23-bit mantissa `(Seed >>> 9) / 8388608`). When `randomSeed === 0`, derives a stable non-zero seed
 * from `entitySeed` matching UE's `InitializeInstancingRandomSeed` non-zero invariant.
 */
export function resolveUe59InstanceSeed(
  randomSeed: number | undefined,
  entitySeed: number,
): number {
  const explicit = (randomSeed ?? 0) >>> 0;
  if (explicit !== 0) return explicit;
  const derived = (Math.imul(entitySeed >>> 0, 2654435761) ^ 0x9e3779b9) >>> 0;
  return derived === 0 ? 1 : derived;
}

export function fillUe59InstanceRandoms(
  out: Float32Array,
  count: number,
  randomSeed: number | undefined,
  entitySeed: number,
): void {
  let seed = resolveUe59InstanceSeed(randomSeed, entitySeed);
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, 196314165) + 907633515) >>> 0;
    out[i] = (seed >>> 9) * (1 / 8388608);
  }
}

export interface SpatialInstancePayloadInput {
  readonly colors?: Float32Array | undefined;
  readonly numCustomDataFloats?: number | undefined;
  readonly customData?: Float32Array | undefined;
  readonly randomSeed?: number | undefined;
}

export interface SpatialInstanceChunk {
  count: number;
  startOffset: number;
  matrices: Float32Array;
  colors: Float32Array | undefined;
  customData: Float32Array | undefined;
  randoms: Float32Array | undefined;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  hasBounds: boolean;
  boundsDirty: boolean;
}

export interface SpatialInstancePlan {
  memberBounds?: ArrayLike<number> | undefined;
  chunkCount: number;
  numCustomDataFloats: number;
  packedMatrices: Float32Array;
  packedColors: Float32Array;
  packedCustomData: Float32Array;
  packedRandoms: Float32Array;
  sourceRandoms: Float32Array;
  readonly chunks: readonly SpatialInstanceChunk[];
}

interface BoxCenterExtent {
  readonly lcx: number;
  readonly lcy: number;
  readonly lcz: number;
  readonly lex: number;
  readonly ley: number;
  readonly lez: number;
  readonly diag: number;
}

function resolveMeshBoxCenterExtent(aabb?: ArrayLike<number>): BoxCenterExtent {
  const x0 = Number(aabb?.[0] ?? -0.5);
  const y0 = Number(aabb?.[1] ?? -0.5);
  const z0 = Number(aabb?.[2] ?? -0.5);
  const x1 = Number(aabb?.[3] ?? 0.5);
  const y1 = Number(aabb?.[4] ?? 0.5);
  const z1 = Number(aabb?.[5] ?? 0.5);
  const lex = Math.max(0.01, (x1 - x0) * 0.5);
  const ley = Math.max(0.01, (y1 - y0) * 0.5);
  const lez = Math.max(0.01, (z1 - z0) * 0.5);
  return {
    lcx: (x0 + x1) * 0.5,
    lcy: (y0 + y1) * 0.5,
    lcz: (z0 + z1) * 0.5,
    lex,
    ley,
    lez,
    diag: Math.max(0.5, lex * 2, ley * 2, lez * 2),
  };
}

function accumulateInstanceAabb(
  m: Float32Array,
  o: number,
  box: BoxCenterExtent,
  dst: Float32Array,
  bOff: number,
): void {
  const m0 = m[o] as number;
  const m1 = m[o + 1] as number;
  const m2 = m[o + 2] as number;
  const m4 = m[o + 4] as number;
  const m5 = m[o + 5] as number;
  const m6 = m[o + 6] as number;
  const m8 = m[o + 8] as number;
  const m9 = m[o + 9] as number;
  const m10 = m[o + 10] as number;
  const wcx = m0 * box.lcx + m4 * box.lcy + m8 * box.lcz + (m[o + 12] as number);
  const wcy = m1 * box.lcx + m5 * box.lcy + m9 * box.lcz + (m[o + 13] as number);
  const wcz = m2 * box.lcx + m6 * box.lcy + m10 * box.lcz + (m[o + 14] as number);
  const wex = Math.abs(m0) * box.lex + Math.abs(m4) * box.ley + Math.abs(m8) * box.lez;
  const wey = Math.abs(m1) * box.lex + Math.abs(m5) * box.ley + Math.abs(m9) * box.lez;
  const wez = Math.abs(m2) * box.lex + Math.abs(m6) * box.ley + Math.abs(m10) * box.lez;
  dst[bOff] = Math.min(dst[bOff] as number, wcx - wex);
  dst[bOff + 1] = Math.min(dst[bOff + 1] as number, wcy - wey);
  dst[bOff + 2] = Math.min(dst[bOff + 2] as number, wcz - wez);
  dst[bOff + 3] = Math.max(dst[bOff + 3] as number, wcx + wex);
  dst[bOff + 4] = Math.max(dst[bOff + 4] as number, wcy + wey);
  dst[bOff + 5] = Math.max(dst[bOff + 5] as number, wcz + wez);
}

function commitChunkBounds(
  chunk: SpatialInstanceChunk,
  raw: Float32Array,
  bOff: number,
  pad: number,
  forceDirty: boolean,
): void {
  const x0 = raw[bOff] as number;
  const y0 = raw[bOff + 1] as number;
  const z0 = raw[bOff + 2] as number;
  const x1 = raw[bOff + 3] as number;
  const y1 = raw[bOff + 4] as number;
  const z1 = raw[bOff + 5] as number;
  const outside =
    !chunk.hasBounds ||
    x0 < chunk.boundsMin[0] ||
    y0 < chunk.boundsMin[1] ||
    z0 < chunk.boundsMin[2] ||
    x1 > chunk.boundsMax[0] ||
    y1 > chunk.boundsMax[1] ||
    z1 > chunk.boundsMax[2];
  if (forceDirty || outside) {
    chunk.boundsMin = [x0 - pad, y0 - pad, z0 - pad];
    chunk.boundsMax = [x1 + pad, y1 + pad, z1 + pad];
    chunk.hasBounds = true;
    chunk.boundsDirty = true;
  } else {
    chunk.boundsDirty = false;
  }
}

function initBoundsScratch(buf: Float32Array, count: number): void {
  for (let c = 0; c < count; c++) {
    const o = c * 6;
    buf[o] = buf[o + 1] = buf[o + 2] = Number.POSITIVE_INFINITY;
    buf[o + 3] = buf[o + 4] = buf[o + 5] = Number.NEGATIVE_INFINITY;
  }
}

function spatialSectorIndex(dx: number, dy: number, dz: number, horizontal: boolean): number {
  const b0 = dx >= 0 ? 4 : 0;
  if (horizontal) {
    return b0 | (dz >= 0 ? 2 : 0) | (Math.abs(dx) >= Math.abs(dz) ? 1 : 0);
  }
  return b0 | (dy >= 0 ? 2 : 0) | (dz >= 0 ? 1 : 0);
}

function measureTranslationSpan(transforms: Float32Array, n: number, out6: Float32Array): void {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    const tx = transforms[o + 12] as number;
    const ty = transforms[o + 13] as number;
    const tz = transforms[o + 14] as number;
    minX = Math.min(minX, tx);
    minY = Math.min(minY, ty);
    minZ = Math.min(minZ, tz);
    maxX = Math.max(maxX, tx);
    maxY = Math.max(maxY, ty);
    maxZ = Math.max(maxZ, tz);
  }
  out6[0] = minX;
  out6[1] = minY;
  out6[2] = minZ;
  out6[3] = maxX;
  out6[4] = maxY;
  out6[5] = maxZ;
}

export class SpatialInstancePartitioner {
  private readonly rowIds: KernelRowIdAllocator;
  constructor(rowIds = new KernelRowIdAllocator()) {
    this.rowIds = rowIds;
  }
  private readonly plans = new Map<number, SpatialInstancePlan>();
  get size(): number {
    return this.plans.size;
  }
  private bucketScratch = new Uint8Array(256);
  private readonly counts = new Int32Array(8);
  private readonly offsets = new Int32Array(8);
  private readonly cursors = new Int32Array(8);
  private readonly bucketToChunk = new Int32Array(8);
  private readonly boundsScratch = new Float32Array(48);
  private readonly spanScratch = new Float32Array(6);
  get(eNum: number): SpatialInstancePlan | undefined {
    return this.plans.get(eNum);
  }
  delete(eNum: number): void {
    this.plans.delete(eNum);
  }
  clear(): void {
    this.plans.clear();
  }
  private ensurePlan(
    eNum: number,
    neededFloats: number,
    neededColorFloats: number,
    neededCustomFloats: number,
    neededRandoms: number,
  ): SpatialInstancePlan {
    let plan = this.plans.get(eNum);
    if (!plan) {
      const chunks: SpatialInstanceChunk[] = [];
      for (let i = 0; i < 8; i++) {
        chunks.push({
          count: 0,
          startOffset: -1,
          matrices: new Float32Array(0),
          colors: undefined,
          customData: undefined,
          randoms: undefined,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
          hasBounds: false,
          boundsDirty: true,
        });
      }
      plan = {
        chunkCount: 0,
        numCustomDataFloats: 0,
        packedMatrices: new Float32Array(neededFloats),
        packedColors: new Float32Array(neededColorFloats),
        packedCustomData: new Float32Array(neededCustomFloats),
        packedRandoms: new Float32Array(neededRandoms),
        sourceRandoms: new Float32Array(neededRandoms),
        chunks,
      };
      this.plans.set(eNum, plan);
    } else {
      if (plan.packedMatrices.length < neededFloats) {
        plan.packedMatrices = new Float32Array(neededFloats);
        for (const ch of plan.chunks) ch.startOffset = -1;
      }
      if (plan.packedColors.length < neededColorFloats) {
        plan.packedColors = new Float32Array(neededColorFloats);
        for (const ch of plan.chunks) ch.startOffset = -1;
      }
      if (plan.packedCustomData.length < neededCustomFloats) {
        plan.packedCustomData = new Float32Array(neededCustomFloats);
        for (const ch of plan.chunks) ch.startOffset = -1;
      }
      if (plan.packedRandoms.length < neededRandoms) {
        plan.packedRandoms = new Float32Array(neededRandoms);
        for (const ch of plan.chunks) ch.startOffset = -1;
      }
      if (plan.sourceRandoms.length < neededRandoms) {
        plan.sourceRandoms = new Float32Array(neededRandoms);
      }
    }
    return plan;
  }
  update(
    eNum: number,
    transforms: Float32Array,
    meshAabb?: ArrayLike<number>,
    payload?: SpatialInstancePayloadInput,
  ): SpatialInstancePlan {
    const n = Math.floor(transforms.length / 16);
    const hasColors = payload?.colors !== undefined && payload.colors.length >= n * 3 && n > 0;
    const rawNumCustom = Math.max(0, Math.trunc(payload?.numCustomDataFloats ?? 0));
    const numCustom =
      rawNumCustom > 0 &&
      payload?.customData !== undefined &&
      payload.customData.length >= n * rawNumCustom
        ? rawNumCustom
        : 0;
    const plan = this.ensurePlan(
      eNum,
      n > 32 ? n * 16 : 0,
      hasColors && n > 32 ? n * 3 : 0,
      numCustom > 0 && n > 32 ? n * numCustom : 0,
      n > 0 ? n : 0,
    );
    plan.memberBounds = meshAabb;
    plan.numCustomDataFloats = numCustom;
    const prevChunks = plan.chunkCount;
    if (n <= 0) {
      plan.chunkCount = 0;
      return plan;
    }
    fillUe59InstanceRandoms(plan.sourceRandoms, n, payload?.randomSeed, eNum);
    const srcColors = hasColors ? payload?.colors : undefined;
    const srcCustom = numCustom > 0 ? payload?.customData : undefined;
    const box = resolveMeshBoxCenterExtent(meshAabb);
    measureTranslationSpan(transforms, n, this.spanScratch);
    const sx = (this.spanScratch[3] as number) - (this.spanScratch[0] as number);
    const sy = (this.spanScratch[4] as number) - (this.spanScratch[1] as number);
    const sz = (this.spanScratch[5] as number) - (this.spanScratch[2] as number);
    if (n <= 32 || Math.max(sx, sy, sz) <= Math.max(6, box.diag * 4)) {
      return this.buildSingleChunk(
        plan,
        transforms,
        srcColors,
        srcCustom,
        numCustom,
        n,
        box,
        prevChunks !== 1,
      );
    }
    const active = this.classifyBuckets(
      transforms,
      n,
      ((this.spanScratch[0] as number) + (this.spanScratch[3] as number)) * 0.5,
      ((this.spanScratch[1] as number) + (this.spanScratch[4] as number)) * 0.5,
      ((this.spanScratch[2] as number) + (this.spanScratch[5] as number)) * 0.5,
      sy < 0.35 * Math.max(sx, sz),
    );
    return this.scatterChunks(
      plan,
      transforms,
      srcColors,
      srcCustom,
      numCustom,
      n,
      box,
      active,
      prevChunks !== active,
    );
  }
  private buildSingleChunk(
    plan: SpatialInstancePlan,
    transforms: Float32Array,
    srcColors: Float32Array | undefined,
    srcCustom: Float32Array | undefined,
    numCustom: number,
    n: number,
    box: BoxCenterExtent,
    countChanged: boolean,
  ): SpatialInstancePlan {
    initBoundsScratch(this.boundsScratch, 1);
    for (let i = 0; i < n; i++)
      accumulateInstanceAabb(transforms, i * 16, box, this.boundsScratch, 0);
    const ch = plan.chunks[0] as SpatialInstanceChunk;
    ch.count = n;
    ch.startOffset = -1;
    ch.matrices = transforms.length === n * 16 ? transforms : transforms.subarray(0, n * 16);
    ch.colors =
      srcColors === undefined
        ? undefined
        : srcColors.length === n * 3
          ? srcColors
          : srcColors.subarray(0, n * 3);
    ch.customData =
      srcCustom === undefined || numCustom === 0
        ? undefined
        : srcCustom.length === n * numCustom
          ? srcCustom
          : srcCustom.subarray(0, n * numCustom);
    ch.randoms = plan.sourceRandoms.subarray(0, n);
    commitChunkBounds(ch, this.boundsScratch, 0, 0.1, countChanged);
    plan.chunkCount = 1;
    return plan;
  }
  private classifyBuckets(
    transforms: Float32Array,
    n: number,
    cx: number,
    cy: number,
    cz: number,
    horizontal: boolean,
  ): number {
    if (this.bucketScratch.length < n) this.bucketScratch = new Uint8Array(n);
    const buckets = this.bucketScratch;
    this.counts.fill(0);
    for (let i = 0; i < n; i++) {
      const o = i * 16;
      const b = spatialSectorIndex(
        (transforms[o + 12] as number) - cx,
        (transforms[o + 13] as number) - cy,
        (transforms[o + 14] as number) - cz,
        horizontal,
      );
      buckets[i] = b;
      this.counts[b] = (this.counts[b] as number) + 1;
    }
    let active = 0;
    let running = 0;
    for (let b = 0; b < 8; b++) {
      const cnt = this.counts[b] as number;
      if (cnt > 0) {
        this.bucketToChunk[b] = active;
        this.offsets[active] = running;
        this.cursors[active] = running;
        running += cnt;
        active += 1;
      } else {
        this.bucketToChunk[b] = -1;
      }
    }
    return active;
  }
  private scatterChunks(
    plan: SpatialInstancePlan,
    transforms: Float32Array,
    srcColors: Float32Array | undefined,
    srcCustom: Float32Array | undefined,
    numCustom: number,
    n: number,
    box: BoxCenterExtent,
    active: number,
    countChanged: boolean,
  ): SpatialInstancePlan {
    initBoundsScratch(this.boundsScratch, active);
    const dst = plan.packedMatrices;
    const dstCol = plan.packedColors;
    const dstCustom = plan.packedCustomData;
    const dstRand = plan.packedRandoms;
    const srcRand = plan.sourceRandoms;
    const buckets = this.bucketScratch;
    for (let i = 0; i < n; i++) {
      const c = this.bucketToChunk[buckets[i] as number] as number;
      const slot = this.cursors[c] as number;
      this.cursors[c] = slot + 1;
      const srcOff = i * 16;
      const dstOff = slot * 16;
      for (let k = 0; k < 16; k++) dst[dstOff + k] = transforms[srcOff + k] as number;
      if (srcColors !== undefined) {
        const sc = i * 3;
        const dc = slot * 3;
        dstCol[dc] = srcColors[sc] as number;
        dstCol[dc + 1] = srcColors[sc + 1] as number;
        dstCol[dc + 2] = srcColors[sc + 2] as number;
      }
      if (srcCustom !== undefined && numCustom > 0) {
        const sOff = i * numCustom;
        const dOff = slot * numCustom;
        for (let k = 0; k < numCustom; k++) dstCustom[dOff + k] = srcCustom[sOff + k] as number;
      }
      dstRand[slot] = srcRand[i] as number;
      accumulateInstanceAabb(transforms, srcOff, box, this.boundsScratch, c * 6);
    }
    for (let c = 0; c < active; c++) {
      const start = this.offsets[c] as number;
      const cnt = (this.cursors[c] as number) - start;
      const ch = plan.chunks[c] as SpatialInstanceChunk;
      if (ch.startOffset !== start || ch.count !== cnt || ch.matrices.buffer !== dst.buffer) {
        ch.matrices = dst.subarray(start * 16, (start + cnt) * 16);
        ch.startOffset = start;
      }
      ch.colors =
        srcColors === undefined ? undefined : dstCol.subarray(start * 3, (start + cnt) * 3);
      ch.customData =
        srcCustom === undefined || numCustom === 0
          ? undefined
          : dstCustom.subarray(start * numCustom, (start + cnt) * numCustom);
      ch.randoms = dstRand.subarray(start, start + cnt);
      ch.count = cnt;
      commitChunkBounds(ch, this.boundsScratch, c * 6, 0.25, countChanged);
    }
    plan.chunkCount = active;
    return plan;
  }
  flushToDelta(
    source: {
      getObjectId(entityId: number): number | undefined;
      getObjectByObjectId(objectId: number):
        | (UpsertObjectInput & {
            localBoundsMin?: readonly [number, number, number] | undefined;
            localBoundsMax?: readonly [number, number, number] | undefined;
            objFlags: number;
          })
        | undefined;
    },
    pending: ReadonlySet<number>,
    trackedSubmeshes: ReadonlyMap<number, number>,
    writer: SceneDeltaWriter,
  ): void {
    if (pending.size === 0) return;
    let boundsUpserts: UpsertObjectInput[] | undefined;
    for (const eNum of pending) {
      const subs = trackedSubmeshes.get(eNum) ?? 0;
      if (subs <= 0) continue;
      const plan = this.plans.get(eNum);
      if (!plan || plan.chunkCount <= 0) {
        this.clearEntityBatches(source, eNum, subs, writer);
        continue;
      }
      boundsUpserts = this.writePlanChunks(source, eNum, subs, plan, writer, boundsUpserts);
    }
    if (boundsUpserts !== undefined) writer.upsertObjects(boundsUpserts);
  }
  private clearEntityBatches(
    source: { getObjectId(entityId: number): number | undefined },
    eNum: number,
    subs: number,
    writer: SceneDeltaWriter,
  ): void {
    for (let s = 0; s < subs; s++) {
      const rid = this.rowIds.get(eNum, s, 0);
      const objId = rid !== undefined ? (source.getObjectId(rid) ?? 0) : 0;
      if (objId > 0) writer.setInstances({ objectId: objId as RenderObjectId, instanceCount: 0 });
    }
  }
  private writePlanChunks(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0],
    eNum: number,
    subs: number,
    plan: SpatialInstancePlan,
    writer: SceneDeltaWriter,
    boundsUpserts: UpsertObjectInput[] | undefined,
  ): UpsertObjectInput[] | undefined {
    let out = boundsUpserts;
    for (let c = 0; c < plan.chunkCount; c++) {
      const ch = plan.chunks[c] as SpatialInstanceChunk;
      for (let s = 0; s < subs; s++) {
        const rid = this.rowIds.get(eNum, s, c);
        const objId = rid !== undefined ? (source.getObjectId(rid) ?? 0) : 0;
        if (!(objId > 0)) continue;
        const rec = source.getObjectByObjectId(objId);
        const noRecv = rec !== undefined && (rec.objFlags & OBJ_FLAG_RECEIVE_SHADOW) === 0;
        writer.setInstances({
          objectId: objId as RenderObjectId,
          instanceCount: ch.count,
          paramZ: noRecv ? -1 : 0,
          flags: ch.colors !== undefined ? INSTANCES_FLAG_HAS_COLORS : 0,
          matrices: ch.matrices,
          memberBounds: plan.memberBounds,
          // The default unit box used for partitioning is not a proven caster bound.
          shadowBounds: ch.hasBounds && plan.memberBounds?.length === 6 ? ch : undefined,
          colors: ch.colors,
          numCustomDataFloats: plan.numCustomDataFloats,
          customData: ch.customData,
          randoms: ch.randoms,
        });
        if (rec && (ch.boundsDirty || rec.localBoundsMin !== ch.boundsMin)) {
          rec.localBoundsMin = ch.boundsMin;
          rec.localBoundsMax = ch.boundsMax;
          out ??= [];
          out.push(rec);
        }
      }
      ch.boundsDirty = false;
    }
    return out;
  }
  releaseRows(
    eNum: number,
    prevSubs: number,
    prevChunks: number,
    keepSubs: number,
    keepChunks: number,
    removed: number[],
    onExtraRowRemoved: (rowId: number) => void,
  ): void {
    for (let c = 0; c < prevChunks; c++) {
      for (let s = 0; s < prevSubs; s++) {
        if (c < keepChunks && s < keepSubs) continue;
        const isPrimary = s === 0 && c === 0;
        const rowId = this.rowIds.release(eNum, s, c);
        if (rowId !== undefined) {
          removed.push(rowId);
          if (!isPrimary) onExtraRowRemoved(rowId);
        }
      }
    }
  }
}
