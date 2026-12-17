// Reflection parity classification, matrix comparison, and tracked-row metadata matching
// for Three.js `InstancedMesh` synchronization in `ThreeDirectSceneSink`.

import { type MaterialId, type MeshId, OBJ_FLAG_TRANSPARENT } from '@forgeax/engine-render-kernel';
import type { BufferGeometry, InstancedMesh } from 'three/src/Three.Core.js';
import type { DirectMaterialEntry } from './direct-asset-cache';

export interface InstancedParityCacheState {
  lastInstanceParityMatrix?: InstancedMesh['instanceMatrix'] | undefined;
  lastInstanceParityVersion?: number | undefined;
  lastInstanceParityCount?: number | undefined;
  lastInstanceParity?: 0 | 1 | 2 | undefined;
}

export interface InstancedParityRowLike {
  readonly meshId: MeshId;
  readonly submeshStart: number;
  readonly materialId: MaterialId;
  readonly layerMask: number;
  readonly objFlags: number;
  readonly queue: number;
  readonly skinSlot: number;
}

export interface InstancedAttrCacheState {
  instances?: {
    readonly parentMatrix: Float64Array;
    matrix: InstancedMesh['instanceMatrix'];
    color: InstancedMesh['instanceColor'];
    matrixVersion: number;
    colorVersion: number;
  };
}

export function isMirroredMatrix(m: ArrayLike<number>, offset = 0): boolean {
  const m0 = m[offset] as number;
  const m1 = m[offset + 1] as number;
  const m2 = m[offset + 2] as number;
  const m4 = m[offset + 4] as number;
  const m5 = m[offset + 5] as number;
  const m6 = m[offset + 6] as number;
  const m8 = m[offset + 8] as number;
  const m9 = m[offset + 9] as number;
  const m10 = m[offset + 10] as number;
  return m0 * (m5 * m10 - m6 * m9) - m4 * (m1 * m10 - m2 * m9) + m8 * (m1 * m6 - m2 * m5) < 0;
}

/**
 * Classifies combined reflection parity (`det(matrixWorld * instanceMatrix[i]) < 0`) across an
 * `InstancedMesh`: `0` = all non-mirrored, `1` = all mirrored, `2` = mixed per-instance parity.
 */
export function resolveInstancedParity(
  state: InstancedParityCacheState,
  mesh: InstancedMesh,
  count: number,
): 0 | 1 | 2 {
  const matAttr = mesh.instanceMatrix;
  const ver = matAttr.version;
  let localParity = state.lastInstanceParity;
  if (
    localParity === undefined ||
    state.lastInstanceParityMatrix !== matAttr ||
    state.lastInstanceParityVersion !== ver ||
    state.lastInstanceParityCount !== count
  ) {
    const arr = matAttr.array;
    let sawPos = false;
    let sawNeg = false;
    for (let i = 0; i < count; i++) {
      if (isMirroredMatrix(arr, i * 16)) sawNeg = true;
      else sawPos = true;
      if (sawPos && sawNeg) break;
    }
    localParity = sawPos && sawNeg ? 2 : sawNeg ? 1 : 0;
    state.lastInstanceParityMatrix = matAttr;
    state.lastInstanceParityVersion = ver;
    state.lastInstanceParityCount = count;
    state.lastInstanceParity = localParity;
  }
  if (localParity === 2) return 2;
  const parentMirrored = isMirroredMatrix(mesh.matrixWorld.elements);
  return (localParity === 1) !== parentMirrored ? 1 : 0;
}

export function matsDiffer16At(
  buf: ArrayLike<number>,
  off: number,
  b: ArrayLike<number>,
  start = 0,
): boolean {
  return (
    buf[off + 12] !== b[start + 12] ||
    buf[off + 13] !== b[start + 13] ||
    buf[off + 14] !== b[start + 14] ||
    buf[off] !== b[start] ||
    buf[off + 5] !== b[start + 5] ||
    buf[off + 10] !== b[start + 10] ||
    buf[off + 1] !== b[start + 1] ||
    buf[off + 2] !== b[start + 2] ||
    buf[off + 3] !== b[start + 3] ||
    buf[off + 4] !== b[start + 4] ||
    buf[off + 6] !== b[start + 6] ||
    buf[off + 7] !== b[start + 7] ||
    buf[off + 8] !== b[start + 8] ||
    buf[off + 9] !== b[start + 9] ||
    buf[off + 11] !== b[start + 11] ||
    buf[off + 15] !== b[start + 15]
  );
}

export function copyMat16At(
  buf: Float64Array | Float32Array,
  off: number,
  src: ArrayLike<number>,
): void {
  buf[off] = src[0] as number;
  buf[off + 1] = src[1] as number;
  buf[off + 2] = src[2] as number;
  buf[off + 3] = src[3] as number;
  buf[off + 4] = src[4] as number;
  buf[off + 5] = src[5] as number;
  buf[off + 6] = src[6] as number;
  buf[off + 7] = src[7] as number;
  buf[off + 8] = src[8] as number;
  buf[off + 9] = src[9] as number;
  buf[off + 10] = src[10] as number;
  buf[off + 11] = src[11] as number;
  buf[off + 12] = src[12] as number;
  buf[off + 13] = src[13] as number;
  buf[off + 14] = src[14] as number;
  buf[off + 15] = src[15] as number;
}

export function resolveEffectiveRowQueue(
  row: InstancedParityRowLike | undefined,
  flags: number,
  queue: number,
): number {
  if (
    row !== undefined &&
    (flags & OBJ_FLAG_TRANSPARENT) !== 0 &&
    queue >= 3000 &&
    queue < 4000 &&
    row.queue >= 3000 &&
    row.queue < 4000
  ) {
    return row.queue;
  }
  return queue;
}

export function rowMetadataMatches(
  row: InstancedParityRowLike,
  meshId: MeshId,
  submeshIndex: number,
  materialId: MaterialId,
  layerMask: number,
  flags: number,
  queue: number,
  skinSlot: number,
): boolean {
  return (
    row.meshId === meshId &&
    row.submeshStart === submeshIndex &&
    row.materialId === materialId &&
    row.layerMask === layerMask &&
    row.objFlags === flags &&
    row.queue === queue &&
    row.skinSlot === skinSlot
  );
}

export function allMixedInstancedRowsMatch(
  rows: readonly InstancedParityRowLike[],
  meshId: MeshId,
  normalMat: DirectMaterialEntry,
  mirroredMat: DirectMaterialEntry,
  layerMask: number,
  flags: number,
  parentElems: readonly number[],
  instArr: ArrayLike<number>,
): boolean {
  const parentMirrored = isMirroredMatrix(parentElems);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined) return false;
    const expectedMat =
      parentMirrored !== isMirroredMatrix(instArr, i * 16) ? mirroredMat : normalMat;
    const effectiveQueue = resolveEffectiveRowQueue(row, flags, expectedMat.queue);
    if (
      !rowMetadataMatches(
        row,
        meshId,
        0,
        expectedMat.materialId,
        layerMask,
        flags,
        effectiveQueue,
        0,
      )
    ) {
      return false;
    }
  }
  return true;
}

export const INSTANCE_MATRICES = 1;
export const INSTANCE_COLORS = 2;
export const INSTANCE_PARENT = 4;

export function syncInstanceAttributes(
  state: InstancedAttrCacheState,
  mesh: InstancedMesh,
  skipParentCompare = false,
): number {
  const parentElems = mesh.matrixWorld.elements;
  state.instances ??= {
    parentMatrix: new Float64Array(16),
    matrix: mesh.instanceMatrix,
    color: mesh.instanceColor,
    matrixVersion: -1,
    colorVersion: -1,
  };
  const instances = state.instances;
  const parentChanged =
    instances.matrixVersion === -1 ||
    (!skipParentCompare && matsDiffer16At(instances.parentMatrix, 0, parentElems));
  const matricesDirty =
    instances.matrix !== mesh.instanceMatrix ||
    instances.matrixVersion !== mesh.instanceMatrix.version;
  const colorsDirty =
    (instances.color !== null || mesh.instanceColor !== null) &&
    (instances.color !== mesh.instanceColor ||
      instances.colorVersion !== (mesh.instanceColor?.version ?? -1));
  if (parentChanged) copyMat16At(instances.parentMatrix, 0, parentElems);
  instances.matrix = mesh.instanceMatrix;
  instances.matrixVersion = mesh.instanceMatrix.version;
  instances.color = mesh.instanceColor;
  instances.colorVersion = mesh.instanceColor?.version ?? -1;
  return (
    (matricesDirty ? INSTANCE_MATRICES : 0) |
    (colorsDirty ? INSTANCE_COLORS : 0) |
    (parentChanged ? INSTANCE_PARENT : 0)
  );
}

let sharedIdentityInstanceMatrices = new Float32Array(0);
let sharedIdentityInstanceCapacity = 0;

export function getIdentityInstanceMatrices(count: number): Float32Array {
  if (count > sharedIdentityInstanceCapacity) {
    let nextCap = Math.max(16, sharedIdentityInstanceCapacity);
    while (nextCap < count) nextCap *= 2;
    const next = new Float32Array(nextCap * 16);
    for (let i = 0; i < nextCap; i++) {
      const o = i * 16;
      next[o] = 1;
      next[o + 5] = 1;
      next[o + 10] = 1;
      next[o + 15] = 1;
    }
    sharedIdentityInstanceMatrices = next;
    sharedIdentityInstanceCapacity = nextCap;
  }
  return sharedIdentityInstanceMatrices.subarray(0, count * 16);
}

export function readGeometryInstanceCount(geometry: BufferGeometry): number | undefined {
  const g = geometry as unknown as {
    readonly indirect?: { readonly array?: ArrayLike<number> } | null;
    readonly indirectOffset?: number;
    readonly isInstancedBufferGeometry?: boolean;
    readonly instanceCount?: number;
  };
  const arr = g.indirect?.array;
  if (arr !== undefined && arr !== null) {
    const u32Idx = ((g.indirectOffset ?? 0) >>> 2) + 1;
    return Math.max(0, (arr[u32Idx] ?? 0) | 0);
  }
  if (g.isInstancedBufferGeometry !== true) return undefined;
  let attributeCapacity = Number.POSITIVE_INFINITY;
  for (const attr of Object.values(geometry.attributes)) {
    const source = attr as {
      readonly count: number;
      readonly isInstancedBufferAttribute?: boolean;
      readonly meshPerAttribute?: number;
      readonly data?: {
        readonly isInstancedInterleavedBuffer?: boolean;
        readonly meshPerAttribute?: number;
      };
    };
    const repeats = source.isInstancedBufferAttribute
      ? (source.meshPerAttribute ?? 1)
      : source.data?.isInstancedInterleavedBuffer
        ? (source.data.meshPerAttribute ?? 1)
        : 0;
    if (repeats > 0) attributeCapacity = Math.min(attributeCapacity, source.count * repeats);
  }
  const count = g.instanceCount ?? Number.POSITIVE_INFINITY;
  const available = Math.min(count, attributeCapacity);
  return Number.isFinite(available) ? Math.max(0, available | 0) : 1;
}
