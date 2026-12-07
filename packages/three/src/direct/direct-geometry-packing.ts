// Geometry attribute, index, submesh, and morph-target packing for Direct-to-RenderKernel.

import type {
  KernelPrimitiveTopology,
  KernelStandardSceneRenderer,
  KernelStandardSubmeshInput,
} from '@forgeax/engine-render-kernel';
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
} from 'three/src/Three.Core.js';

import type { DirectMeshRefToken } from './direct-asset-cache-gc';

export type ThreeAttribute = BufferAttribute | InterleavedBufferAttribute;

export interface DirectMeshEntry {
  readonly key: string;
  readonly record: NonNullable<ReturnType<KernelStandardSceneRenderer['getMeshRecord']>>;
  readonly refToken?: DirectMeshRefToken | undefined;
  posVersion: number;
  normVersion: number;
  uvVersion: number;
  colorVersion?: number | undefined;
  colorAttr?: ThreeAttribute | undefined;
  skinIdxAttr?: ThreeAttribute | undefined;
  skinIdxVersion?: number | undefined;
  skinWgtAttr?: ThreeAttribute | undefined;
  skinWgtVersion?: number | undefined;
  idxVersion: number;
  drawRangeStart: number;
  drawRangeCount: number;
  refCount: number;
  lastCheckedEpoch: number;
  stagingVertices?: Float32Array | undefined;
  sharedAttrs?: readonly unknown[] | undefined;
}

export interface DirectMorphMeshState {
  readonly entry: DirectMeshEntry;
  readonly baseVertices: Float32Array;
  readonly stagingVertices: Float32Array;
  lastWeights: Float64Array;
  readonly geometry: BufferGeometry;
  readonly grouped: boolean;
}

export interface CustomAttrPackSlot {
  readonly name: string;
  readonly inlineAttribute?: unknown;
}

export function computeCustomAttrsVersions(
  geometry: BufferGeometry | undefined,
  slots: readonly CustomAttrPackSlot[],
  out: number[],
): boolean {
  let changed = out.length !== slots.length;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i] as CustomAttrPackSlot;
    const attr = (slot.inlineAttribute ?? geometry?.attributes[slot.name]) as
      | ThreeAttribute
      | undefined;
    const ver = attrVersion(attr);
    if (out[i] !== ver) {
      out[i] = ver;
      changed = true;
    }
  }
  out.length = slots.length;
  return changed;
}

type DenseTypedArray =
  | Float32Array
  | Uint8Array
  | Uint8ClampedArray
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array;

interface TypedAttrView {
  readonly arr: DenseTypedArray;
  readonly stride: number;
  readonly offset: number;
  readonly itemSize: number;
  readonly denom: number;
  readonly signedClamp: boolean;
}

const PACK_CHUNK_VERTICES = 1024;

function resolveNormScale(
  arr: DenseTypedArray,
  normalized: boolean,
): { readonly denom: number; readonly signedClamp: boolean } {
  if (!normalized || arr instanceof Float32Array) return { denom: 1, signedClamp: false };
  if (arr instanceof Uint8Array || arr instanceof Uint8ClampedArray) {
    return { denom: 255, signedClamp: false };
  }
  if (arr instanceof Int8Array) return { denom: 127, signedClamp: true };
  if (arr instanceof Uint16Array) return { denom: 65535, signedClamp: false };
  if (arr instanceof Int16Array) return { denom: 32767, signedClamp: true };
  if (arr instanceof Uint32Array) return { denom: 4294967295, signedClamp: false };
  return { denom: 2147483647, signedClamp: true };
}

function isSupportedDenseArray(arr: unknown): arr is DenseTypedArray {
  return (
    arr instanceof Float32Array ||
    arr instanceof Uint8Array ||
    arr instanceof Uint8ClampedArray ||
    arr instanceof Int8Array ||
    arr instanceof Uint16Array ||
    arr instanceof Int16Array ||
    arr instanceof Uint32Array ||
    arr instanceof Int32Array
  );
}

function resolveTypedAttr(
  attr: ThreeAttribute | undefined,
  minCount: number,
): TypedAttrView | undefined {
  if (attr === undefined || attr.count < minCount) return undefined;
  if ((attr as { readonly isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true) {
    return undefined;
  }
  const isInterleaved = (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const rawArr = isInterleaved
    ? (attr as InterleavedBufferAttribute).data.array
    : (attr as BufferAttribute).array;
  if (!isSupportedDenseArray(rawArr)) return undefined;
  const stride = isInterleaved ? (attr as InterleavedBufferAttribute).data.stride : attr.itemSize;
  const offset = isInterleaved ? (attr as InterleavedBufferAttribute).offset : 0;
  const itemSize = attr.itemSize;
  if (minCount > 0 && (minCount - 1) * stride + offset + itemSize > rawArr.length) {
    return undefined;
  }
  const { denom, signedClamp } = resolveNormScale(rawArr, attr.normalized === true);
  return { arr: rawArr, stride, offset, itemSize, denom, signedClamp };
}

function decodeScalar(v: number, denom: number, signedClamp: boolean): number {
  if (denom === 1) return v;
  const scaled = v / denom;
  return signedClamp && scaled < -1 ? -1 : scaled;
}

function packCustomAttrSlotTyped(
  data: Float32Array,
  stride: number,
  slotIdx: number,
  count: number,
  view: TypedAttrView,
): void {
  const { arr, stride: srcStride, offset: srcOff, itemSize, denom, signedClamp } = view;
  const dstStep = stride * 4;
  if (arr instanceof Float32Array && denom === 1) {
    for (
      let i = 0, dst = slotIdx * 4, src = srcOff;
      i < count;
      i++, dst += dstStep, src += srcStride
    ) {
      data[dst] = itemSize >= 1 ? (arr[src] as number) : 0;
      data[dst + 1] = itemSize >= 2 ? (arr[src + 1] as number) : 0;
      data[dst + 2] = itemSize >= 3 ? (arr[src + 2] as number) : 0;
      data[dst + 3] = itemSize >= 4 ? (arr[src + 3] as number) : 0;
    }
    return;
  }
  for (
    let i = 0, dst = slotIdx * 4, src = srcOff;
    i < count;
    i++, dst += dstStep, src += srcStride
  ) {
    data[dst] = itemSize >= 1 ? decodeScalar(arr[src] as number, denom, signedClamp) : 0;
    data[dst + 1] = itemSize >= 2 ? decodeScalar(arr[src + 1] as number, denom, signedClamp) : 0;
    data[dst + 2] = itemSize >= 3 ? decodeScalar(arr[src + 2] as number, denom, signedClamp) : 0;
    data[dst + 3] = itemSize >= 4 ? decodeScalar(arr[src + 3] as number, denom, signedClamp) : 0;
  }
}

/** Pack getter-based attributes as vec4 slots, with zero padding for short items. */
export function packAttributeGetterSlot(
  attr: ThreeAttribute,
  count: number,
  stride: number,
  slotIndex: number,
  out: Float32Array,
): void {
  const itemSize = attr.itemSize;
  for (let i = 0; i < count; i++) {
    const offset = (i * stride + slotIndex) * 4;
    out[offset] = itemSize >= 1 ? attr.getX(i) : 0;
    out[offset + 1] = itemSize >= 2 ? attr.getY(i) : 0;
    out[offset + 2] = itemSize >= 3 ? attr.getZ(i) : 0;
    out[offset + 3] = itemSize >= 4 ? attr.getW(i) : 0;
  }
}

export function packCustomAttrsToFloat32(
  geometry: BufferGeometry | undefined,
  slots: readonly CustomAttrPackSlot[],
  staging?: Float32Array,
): { readonly data: Float32Array; readonly floatCount: number } {
  const stride = Math.max(1, slots.length);
  let elemCount = 1;
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as CustomAttrPackSlot;
    const attr = (slot.inlineAttribute ?? geometry?.attributes[slot.name]) as
      | ThreeAttribute
      | undefined;
    if (attr !== undefined && attr.count > elemCount) elemCount = attr.count;
  }
  const needed = elemCount * stride * 4;
  const data =
    staging !== undefined && staging.length >= needed ? staging : new Float32Array(needed);
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as CustomAttrPackSlot;
    const attr = (slot.inlineAttribute ?? geometry?.attributes[slot.name]) as
      | ThreeAttribute
      | undefined;
    const count = attr !== undefined ? Math.min(elemCount, attr.count) : 0;
    const typed = count > 0 ? resolveTypedAttr(attr, count) : undefined;
    if (typed !== undefined) {
      packCustomAttrSlotTyped(data, stride, s, count, typed);
    } else if (attr !== undefined && count > 0) {
      packAttributeGetterSlot(attr, count, stride, s, data);
    }
    for (let i = count; i < elemCount; i++) {
      const off = (i * stride + s) * 4;
      data[off] = 0;
      data[off + 1] = 0;
      data[off + 2] = 0;
      data[off + 3] = 0;
    }
  }
  return { data, floatCount: needed };
}

export function attrVersion(attr: ThreeAttribute | undefined): number {
  if (attr === undefined) return -1;
  const interleaved = attr as InterleavedBufferAttribute;
  return interleaved.isInterleavedBufferAttribute === true
    ? interleaved.data.version
    : (attr as BufferAttribute).version;
}

function readVecComponent(attr: ThreeAttribute | undefined, idx: number, comp: number): number {
  if (attr === undefined) return 0;
  if (comp === 0) return attr.getX(idx);
  if (comp === 1) return attr.getY(idx);
  if (comp === 2) return attr.getZ(idx);
  return attr.getW(idx);
}

function writeVertexTail(
  out: Float32Array,
  base: number,
  i: number,
  uv: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  vCol: ThreeAttribute | undefined,
  skinIdx: ThreeAttribute | undefined,
  skinWgt: ThreeAttribute | undefined,
  skinned: boolean,
): void {
  out[base + 6] = uv !== undefined ? uv.getX(i) : 0;
  out[base + 7] = uv !== undefined ? uv.getY(i) : 0;
  if (vCol !== undefined) {
    out[base + 8] = vCol.getX(i);
    out[base + 9] = vCol.getY(i);
    out[base + 10] = vCol.getZ(i);
    out[base + 11] = 2;
  } else if (tan !== undefined) {
    out[base + 8] = tan.getX(i);
    out[base + 9] = tan.getY(i);
    out[base + 10] = tan.getZ(i);
    out[base + 11] = tan.itemSize >= 4 ? tan.getW(i) : 1;
  } else {
    out[base + 8] = 0;
    out[base + 9] = 0;
    out[base + 10] = 0;
    out[base + 11] = 0;
  }
  if (skinned) {
    out[base + 12] = readVecComponent(skinIdx, i, 0);
    out[base + 13] = readVecComponent(skinIdx, i, 1);
    out[base + 14] = readVecComponent(skinIdx, i, 2);
    out[base + 15] = readVecComponent(skinIdx, i, 3);
    out[base + 16] = readVecComponent(skinWgt, i, 0);
    out[base + 17] = readVecComponent(skinWgt, i, 1);
    out[base + 18] = readVecComponent(skinWgt, i, 2);
    out[base + 19] = readVecComponent(skinWgt, i, 3);
  }
}

function expandBounds(
  bMin: [number, number, number],
  bMax: [number, number, number],
  px: number,
  py: number,
  pz: number,
): void {
  if (px < bMin[0]) bMin[0] = px;
  if (py < bMin[1]) bMin[1] = py;
  if (pz < bMin[2]) bMin[2] = pz;
  if (px > bMax[0]) bMax[0] = px;
  if (py > bMax[1]) bMax[1] = py;
  if (pz > bMax[2]) bMax[2] = pz;
}

function denseFloat32(
  attr: ThreeAttribute | undefined,
  expectedItemSize: number,
  minCount: number,
): Float32Array | undefined {
  if (attr === undefined) return undefined;
  if ((attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true) {
    return undefined;
  }
  const ba = attr as BufferAttribute;
  if (ba.normalized || ba.itemSize !== expectedItemSize) return undefined;
  if (!(ba.array instanceof Float32Array)) return undefined;
  return ba.array.length >= minCount * expectedItemSize ? ba.array : undefined;
}

function packDenseStaticVertices(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array | undefined,
  uvF32: Float32Array | undefined,
  triColF32: Float32Array | undefined,
): {
  readonly vertices: Float32Array;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const base = i * 12;
    const i3 = i * 3;
    const px = posF32[i3] as number;
    const py = posF32[i3 + 1] as number;
    const pz = posF32[i3 + 2] as number;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;

    if (normF32 !== undefined) {
      out[base + 3] = normF32[i3] as number;
      out[base + 4] = normF32[i3 + 1] as number;
      out[base + 5] = normF32[i3 + 2] as number;
    } else {
      out[base + 3] = 0;
      out[base + 4] = 0;
      out[base + 5] = 0;
    }

    if (uvF32 !== undefined) {
      const i2 = i * 2;
      out[base + 6] = uvF32[i2] as number;
      out[base + 7] = uvF32[i2 + 1] as number;
    } else {
      out[base + 6] = 0;
      out[base + 7] = 0;
    }

    if (triColF32 !== undefined) {
      out[base + 8] = triColF32[i3] as number;
      out[base + 9] = triColF32[i3 + 1] as number;
      out[base + 10] = triColF32[i3 + 2] as number;
      out[base + 11] = 2;
    } else {
      out[base + 8] = 0;
      out[base + 9] = 0;
      out[base + 10] = 0;
      out[base + 11] = 0;
    }
  }
  return {
    vertices: out,
    vertexCount: count,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

function tryPackDenseStaticVertices(
  out: Float32Array,
  count: number,
  skinned: boolean,
  col: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  pos: ThreeAttribute,
  norm: ThreeAttribute | undefined,
  uv: ThreeAttribute | undefined,
  triCol: ThreeAttribute | undefined,
):
  | {
      readonly vertices: Float32Array;
      readonly vertexCount: number;
      readonly boundsMin: [number, number, number];
      readonly boundsMax: [number, number, number];
    }
  | undefined {
  if (skinned || col !== undefined || (tan !== undefined && triCol === undefined)) return undefined;
  const posF32 = denseFloat32(pos, 3, count);
  if (posF32 === undefined) return undefined;
  const normF32 = denseFloat32(norm, 3, count);
  if (norm !== undefined && normF32 === undefined) return undefined;
  const uvF32 = denseFloat32(uv, 2, count);
  if (uv !== undefined && uvF32 === undefined) return undefined;
  const triColF32 = denseFloat32(triCol, 3, count);
  if (triCol !== undefined && triColF32 === undefined) return undefined;
  return packDenseStaticVertices(out, count, posF32, normF32, uvF32, triColF32);
}

function packPosChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  pos: TypedAttrView,
  bMin: [number, number, number],
  bMax: [number, number, number],
): void {
  let minX = bMin[0];
  let minY = bMin[1];
  let minZ = bMin[2];
  let maxX = bMax[0];
  let maxY = bMax[1];
  let maxZ = bMax[2];
  const { arr, stride: sStride, offset: sOff, denom, signedClamp } = pos;
  if (arr instanceof Float32Array && denom === 1) {
    for (
      let i = start, base = start * stride, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      const px = arr[src] as number;
      const py = arr[src + 1] as number;
      const pz = arr[src + 2] as number;
      out[base] = px;
      out[base + 1] = py;
      out[base + 2] = pz;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (pz < minZ) minZ = pz;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
      if (pz > maxZ) maxZ = pz;
    }
  } else {
    for (
      let i = start, base = start * stride, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      const px = decodeScalar(arr[src] as number, denom, signedClamp);
      const py = decodeScalar(arr[src + 1] as number, denom, signedClamp);
      const pz = decodeScalar(arr[src + 2] as number, denom, signedClamp);
      out[base] = px;
      out[base + 1] = py;
      out[base + 2] = pz;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (pz < minZ) minZ = pz;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
      if (pz > maxZ) maxZ = pz;
    }
  }
  bMin[0] = minX;
  bMin[1] = minY;
  bMin[2] = minZ;
  bMax[0] = maxX;
  bMax[1] = maxY;
  bMax[2] = maxZ;
}

function packVec3Chunk(
  out: Float32Array,
  stride: number,
  dstOff: number,
  start: number,
  end: number,
  view: TypedAttrView | undefined,
  defX: number,
  defY: number,
  defZ: number,
): void {
  if (view === undefined) {
    for (let i = start, base = start * stride + dstOff; i < end; i++, base += stride) {
      out[base] = defX;
      out[base + 1] = defY;
      out[base + 2] = defZ;
    }
    return;
  }
  const { arr, stride: sStride, offset: sOff, denom, signedClamp } = view;
  if (arr instanceof Float32Array && denom === 1) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = arr[src] as number;
      out[base + 1] = arr[src + 1] as number;
      out[base + 2] = arr[src + 2] as number;
    }
    return;
  }
  if (denom === 255 && !signedClamp) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = (arr[src] as number) / 255;
      out[base + 1] = (arr[src + 1] as number) / 255;
      out[base + 2] = (arr[src + 2] as number) / 255;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = decodeScalar(arr[src] as number, denom, signedClamp);
    out[base + 1] = decodeScalar(arr[src + 1] as number, denom, signedClamp);
    out[base + 2] = decodeScalar(arr[src + 2] as number, denom, signedClamp);
  }
}

function packVec2Chunk(
  out: Float32Array,
  stride: number,
  dstOff: number,
  start: number,
  end: number,
  view: TypedAttrView | undefined,
): void {
  if (view === undefined) {
    for (let i = start, base = start * stride + dstOff; i < end; i++, base += stride) {
      out[base] = 0;
      out[base + 1] = 0;
    }
    return;
  }
  const { arr, stride: sStride, offset: sOff, denom, signedClamp } = view;
  if (arr instanceof Float32Array && denom === 1) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = arr[src] as number;
      out[base + 1] = arr[src + 1] as number;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = decodeScalar(arr[src] as number, denom, signedClamp);
    out[base + 1] = decodeScalar(arr[src + 1] as number, denom, signedClamp);
  }
}

function packVec4Chunk(
  out: Float32Array,
  stride: number,
  dstOff: number,
  start: number,
  end: number,
  view: TypedAttrView | undefined,
  defW: number,
): void {
  if (view === undefined) {
    for (let i = start, base = start * stride + dstOff; i < end; i++, base += stride) {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = 0;
      out[base + 3] = 0;
    }
    return;
  }
  const { arr, stride: sStride, offset: sOff, itemSize, denom, signedClamp } = view;
  const hasW = itemSize >= 4;
  if (denom === 1) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = arr[src] as number;
      out[base + 1] = arr[src + 1] as number;
      out[base + 2] = arr[src + 2] as number;
      out[base + 3] = hasW ? (arr[src + 3] as number) : defW;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = decodeScalar(arr[src] as number, denom, signedClamp);
    out[base + 1] = decodeScalar(arr[src + 1] as number, denom, signedClamp);
    out[base + 2] = decodeScalar(arr[src + 2] as number, denom, signedClamp);
    out[base + 3] = hasW ? decodeScalar(arr[src + 3] as number, denom, signedClamp) : defW;
  }
}

function packLineColorAlphaChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  colView: TypedAttrView,
): void {
  const { arr, stride: sStride, offset: sOff, itemSize, denom, signedClamp } = colView;
  if (itemSize < 4) {
    for (let i = start, base = start * stride + 8; i < end; i++, base += stride) {
      out[base] = 1;
      out[base + 3] = -1;
    }
    return;
  }
  if (denom === 1) {
    for (
      let i = start, base = start * stride + 8, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = arr[src] as number;
      out[base + 3] = -1;
    }
    return;
  }
  for (
    let i = start, base = start * stride + 8, src = start * sStride + sOff + 3;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = decodeScalar(arr[src] as number, denom, signedClamp);
    out[base + 3] = -1;
  }
}

function packColorTailChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  tanView: TypedAttrView | undefined,
  triColView: TypedAttrView | undefined,
  colView: TypedAttrView | undefined,
): void {
  if (triColView !== undefined) {
    packVec3Chunk(out, stride, 8, start, end, triColView, 0, 0, 0);
    for (let i = start, base = start * stride + 11; i < end; i++, base += stride) {
      out[base] = 2;
    }
  } else if (tanView !== undefined) {
    packVec4Chunk(out, stride, 8, start, end, tanView, 1);
  } else {
    for (let i = start, base = start * stride + 8; i < end; i++, base += stride) {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = 0;
      out[base + 3] = 0;
    }
  }
  if (colView !== undefined) {
    packLineColorAlphaChunk(out, stride, start, end, colView);
  }
}

function resolveOptionalTypedAttr(
  attr: ThreeAttribute | undefined,
  count: number,
  minItemSize: number,
): { readonly ok: boolean; readonly view: TypedAttrView | undefined } {
  if (attr === undefined) return { ok: true, view: undefined };
  const view = resolveTypedAttr(attr, count);
  return view !== undefined && view.itemSize >= minItemSize
    ? { ok: true, view }
    : { ok: false, view: undefined };
}

function tryPackTypedVertices(
  out: Float32Array,
  stride: number,
  count: number,
  skinned: boolean,
  pos: ThreeAttribute,
  norm: ThreeAttribute | undefined,
  col: ThreeAttribute | undefined,
  uv: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  triCol: ThreeAttribute | undefined,
  skinIdx: ThreeAttribute | undefined,
  skinWgt: ThreeAttribute | undefined,
):
  | {
      readonly vertices: Float32Array;
      readonly vertexCount: number;
      readonly boundsMin: [number, number, number];
      readonly boundsMax: [number, number, number];
    }
  | undefined {
  const posR = resolveOptionalTypedAttr(pos, count, 3);
  const colR = resolveOptionalTypedAttr(col, count, 3);
  const normR = resolveOptionalTypedAttr(col === undefined ? norm : undefined, count, 3);
  const uvR = resolveOptionalTypedAttr(uv, count, 2);
  const triColR = resolveOptionalTypedAttr(triCol, count, 3);
  const tanR = resolveOptionalTypedAttr(triCol === undefined ? tan : undefined, count, 3);
  const skinIdxR = resolveOptionalTypedAttr(skinned ? skinIdx : undefined, count, 4);
  const skinWgtR = resolveOptionalTypedAttr(skinned ? skinWgt : undefined, count, 4);
  if (
    !posR.ok ||
    posR.view === undefined ||
    !colR.ok ||
    !normR.ok ||
    !uvR.ok ||
    !tanR.ok ||
    !triColR.ok ||
    !skinIdxR.ok ||
    !skinWgtR.ok
  ) {
    return undefined;
  }

  const bMin: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const bMax: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (let start = 0; start < count; start += PACK_CHUNK_VERTICES) {
    const end = Math.min(count, start + PACK_CHUNK_VERTICES);
    packPosChunk(out, stride, start, end, posR.view, bMin, bMax);
    packVec3Chunk(out, stride, 3, start, end, colR.view ?? normR.view, 0, 0, 0);
    packVec2Chunk(out, stride, 6, start, end, uvR.view);
    packColorTailChunk(out, stride, start, end, tanR.view, triColR.view, colR.view);
    if (skinned) {
      packVec4Chunk(out, stride, 12, start, end, skinIdxR.view, 0);
      packVec4Chunk(out, stride, 16, start, end, skinWgtR.view, 0);
    }
  }
  return { vertices: out, vertexCount: count, boundsMin: bMin, boundsMax: bMax };
}

function readGeometryPackingAttributes(
  geometry: BufferGeometry,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  uvChannel: number,
) {
  const colorAttr = geometry.getAttribute('color') as ThreeAttribute | undefined;
  const uvName = uvChannel > 0 ? `uv${uvChannel}` : 'uv';
  return {
    norm: geometry.getAttribute('normal') as ThreeAttribute | undefined,
    col: primitiveTopology !== 'triangle-list' ? colorAttr : undefined,
    triCol: primitiveTopology === 'triangle-list' ? colorAttr : undefined,
    uv: geometry.getAttribute(uvName) as ThreeAttribute | undefined,
    tan: geometry.getAttribute('tangent') as ThreeAttribute | undefined,
    skinIdx: skinned
      ? (geometry.getAttribute('skinIndex') as ThreeAttribute | undefined)
      : undefined,
    skinWgt: skinned
      ? (geometry.getAttribute('skinWeight') as ThreeAttribute | undefined)
      : undefined,
  };
}

export function packGeometryVertices(
  geometry: BufferGeometry,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
  reuseBuffer?: Float32Array,
  uvChannel = 0,
): {
  readonly vertices: Float32Array;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
} {
  const pos = geometry.getAttribute('position') as ThreeAttribute | undefined;
  const stride = skinned ? 20 : 12;
  if (pos === undefined || pos.count === 0) {
    return {
      vertices: new Float32Array(stride),
      vertexCount: 1,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
    };
  }
  const { norm, col, triCol, uv, tan, skinIdx, skinWgt } = readGeometryPackingAttributes(
    geometry,
    skinned,
    primitiveTopology,
    uvChannel,
  );

  const count = pos.count;
  const needed = count * stride;
  const out =
    reuseBuffer !== undefined && reuseBuffer.length === needed
      ? reuseBuffer
      : new Float32Array(needed);
  const bMin: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const bMax: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  const fastPacked = tryPackDenseStaticVertices(
    out,
    count,
    skinned,
    col,
    tan,
    pos,
    norm,
    uv,
    triCol,
  );
  if (fastPacked !== undefined) return fastPacked;

  const typedPacked = tryPackTypedVertices(
    out,
    stride,
    count,
    skinned,
    pos,
    norm,
    col,
    uv,
    tan,
    triCol,
    skinIdx,
    skinWgt,
  );
  if (typedPacked !== undefined) return typedPacked;

  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    expandBounds(bMin, bMax, px, py, pz);

    const nx = col !== undefined ? col.getX(i) : norm !== undefined ? norm.getX(i) : 0;
    const ny = col !== undefined ? col.getY(i) : norm !== undefined ? norm.getY(i) : 0;
    const nz = col !== undefined ? col.getZ(i) : norm !== undefined ? norm.getZ(i) : 0;
    out[base + 3] = nx;
    out[base + 4] = ny;
    out[base + 5] = nz;
    writeVertexTail(out, base, i, uv, tan, triCol, skinIdx, skinWgt, skinned);
    if (col !== undefined) {
      out[base + 8] = col.itemSize >= 4 ? col.getW(i) : 1;
      out[base + 11] = -1;
    }
  }
  return { vertices: out, vertexCount: count, boundsMin: bMin, boundsMax: bMax };
}

export function extractGeometryIndices(
  geometry: BufferGeometry,
  vertexCount: number,
  closeLineLoop = false,
  wireframe = false,
): Uint16Array | Uint32Array | undefined {
  const idx = geometry.getIndex();
  if (wireframe) {
    if (idx !== null && idx.count >= 3) {
      const triCount = Math.floor(idx.count / 3);
      const out = new Uint32Array(triCount * 6);
      for (let t = 0; t < triCount; t++) {
        const a = idx.getX(t * 3);
        const b = idx.getX(t * 3 + 1);
        const c = idx.getX(t * 3 + 2);
        const o = t * 6;
        out[o] = a;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = c;
        out[o + 4] = c;
        out[o + 5] = a;
      }
      return out;
    }
    if (vertexCount >= 3) {
      const triCount = Math.floor(vertexCount / 3);
      const out = new Uint32Array(triCount * 6);
      for (let t = 0; t < triCount; t++) {
        const a = t * 3;
        const b = a + 1;
        const c = a + 2;
        const o = t * 6;
        out[o] = a;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = c;
        out[o + 4] = c;
        out[o + 5] = a;
      }
      return out;
    }
    return undefined;
  }
  if (closeLineLoop) {
    if (idx !== null && idx.count >= 2) {
      const n = idx.count;
      const out = new Uint32Array(n * 2);
      for (let i = 0; i < n; i++) {
        out[i * 2] = idx.getX(i);
        out[i * 2 + 1] = idx.getX((i + 1) % n);
      }
      return out;
    }
    if (vertexCount >= 2) {
      const out = new Uint32Array(vertexCount * 2);
      for (let i = 0; i < vertexCount; i++) {
        out[i * 2] = i;
        out[i * 2 + 1] = (i + 1) % vertexCount;
      }
      return out;
    }
    return undefined;
  }
  if (idx === null) return undefined;
  const arr = idx.array;
  if (arr instanceof Uint16Array || arr instanceof Uint32Array) {
    return arr;
  }
  const out = new Uint32Array(idx.count);
  for (let i = 0; i < idx.count; i++) out[i] = idx.getX(i);
  return out;
}

export function buildGeometrySubmeshes(
  geometry: BufferGeometry,
  vertexCount: number,
  indexCount: number,
  useGroups: boolean,
): KernelStandardSubmeshInput[] {
  const isIndexed = indexCount > 0;
  const maxElems = isIndexed ? indexCount : vertexCount;
  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(maxElems, drawStart + Math.max(0, geometry.drawRange.count));

  if (!useGroups || geometry.groups.length === 0) {
    const count = Math.max(0, drawEnd - drawStart);
    return isIndexed
      ? [{ firstIndex: drawStart, indexCount: count, baseVertex: 0, firstVertex: 0, vertexCount }]
      : [
          {
            firstIndex: 0,
            indexCount: 0,
            baseVertex: 0,
            firstVertex: drawStart,
            vertexCount: count,
          },
        ];
  }
  return geometry.groups.map((g) => {
    const start = Math.max(drawStart, g.start);
    const end = Math.min(drawEnd, g.start + g.count);
    const count = Math.max(0, end - start);
    return isIndexed
      ? { firstIndex: start, indexCount: count, baseVertex: 0, firstVertex: 0, vertexCount }
      : { firstIndex: 0, indexCount: 0, baseVertex: 0, firstVertex: start, vertexCount: count };
  });
}

export function morphWeightsMatch(weights: readonly number[], snap: Float64Array): boolean {
  if (weights.length !== snap.length) return false;
  for (let i = 0; i < weights.length; i++) {
    if (snap[i] !== weights[i]) return false;
  }
  return true;
}

/** The other packed channels are immutable across morph weight updates. */
export function morphBaseVertices(
  vertices: Float32Array,
  stride: number,
  count: number,
): Float32Array {
  const base = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) {
    const src = i * stride;
    const dst = i * 9;
    for (let lane = 0; lane < 6; lane++) base[dst + lane] = vertices[src + lane] as number;
    const hasCol = (vertices[src + 11] as number) > 1.5;
    base[dst + 6] = hasCol ? (vertices[src + 8] as number) : 1;
    base[dst + 7] = hasCol ? (vertices[src + 9] as number) : 1;
    base[dst + 8] = hasCol ? (vertices[src + 10] as number) : 1;
  }
  return base;
}

function blendVertexMorphTargets(
  i: number,
  active: number,
  weights: readonly number[],
  positions: readonly ThreeAttribute[] | undefined,
  normals: readonly ThreeAttribute[] | undefined,
  colors: readonly ThreeAttribute[] | undefined,
  relative: boolean,
  base: Float32Array,
  rest: number,
  staging: Float32Array,
  off: number,
  hasMorphColor: boolean,
): void {
  let x = base[rest] as number,
    y = base[rest + 1] as number,
    z = base[rest + 2] as number;
  let nx = base[rest + 3] as number,
    ny = base[rest + 4] as number,
    nz = base[rest + 5] as number;
  let cr = base[rest + 6] as number,
    cg = base[rest + 7] as number,
    cb = base[rest + 8] as number;
  const scale = relative ? 0 : 1;
  const bx = x * scale,
    by = y * scale,
    bz = z * scale;
  const bnx = nx * scale,
    bny = ny * scale,
    bnz = nz * scale;
  const bcr = cr * scale,
    bcg = cg * scale,
    bcb = cb * scale;
  for (let m = 0; m < active; m++) {
    const w = weights[m] ?? 0;
    if (w === 0) continue;
    const position = positions?.[m];
    if (position !== undefined && i < position.count) {
      x = Math.fround(x + (position.getX(i) - bx) * w);
      y = Math.fround(y + (position.getY(i) - by) * w);
      z = Math.fround(z + (position.getZ(i) - bz) * w);
    }
    const normal = normals?.[m];
    if (normal !== undefined && i < normal.count) {
      nx = Math.fround(nx + (normal.getX(i) - bnx) * w);
      ny = Math.fround(ny + (normal.getY(i) - bny) * w);
      nz = Math.fround(nz + (normal.getZ(i) - bnz) * w);
    }
    const color = colors?.[m];
    if (color !== undefined && i < color.count) {
      cr = Math.fround(cr + (color.getX(i) - bcr) * w);
      cg = Math.fround(cg + (color.getY(i) - bcg) * w);
      cb = Math.fround(cb + (color.getZ(i) - bcb) * w);
    }
  }
  staging[off] = x;
  staging[off + 1] = y;
  staging[off + 2] = z;
  staging[off + 3] = nx;
  staging[off + 4] = ny;
  staging[off + 5] = nz;
  if (hasMorphColor) {
    staging[off + 8] = cr;
    staging[off + 9] = cg;
    staging[off + 10] = cb;
    staging[off + 11] = 2;
  }
}

function isDenseFloat32Vec3Attr(attr: ThreeAttribute | undefined, vertexCount: number): boolean {
  if (attr === undefined) return false;
  const rec = attr as ThreeAttribute & {
    readonly isInterleavedBufferAttribute?: boolean;
    readonly normalized?: boolean;
  };
  return (
    rec.isInterleavedBufferAttribute !== true &&
    rec.normalized !== true &&
    attr.itemSize === 3 &&
    attr.count >= vertexCount &&
    attr.array instanceof Float32Array
  );
}

function tryApplyDenseFloat32MorphTargets(
  positions: readonly ThreeAttribute[] | undefined,
  normals: readonly ThreeAttribute[] | undefined,
  weights: readonly number[],
  active: number,
  relative: boolean,
  base: Float32Array,
  staging: Float32Array,
  stride: number,
  vertexCount: number,
): boolean {
  const posArrs: (Float32Array | undefined)[] = [];
  const normArrs: (Float32Array | undefined)[] = [];
  const activeWeights: number[] = [];
  for (let m = 0; m < active; m++) {
    const w = weights[m] ?? 0;
    if (w === 0) continue;
    const pos = positions?.[m];
    const norm = normals?.[m];
    if (pos !== undefined && !isDenseFloat32Vec3Attr(pos, vertexCount)) return false;
    if (norm !== undefined && !isDenseFloat32Vec3Attr(norm, vertexCount)) return false;
    posArrs.push(pos !== undefined ? (pos.array as Float32Array) : undefined);
    normArrs.push(norm !== undefined ? (norm.array as Float32Array) : undefined);
    activeWeights.push(w);
  }
  const activeCount = activeWeights.length;
  const scale = relative ? 0 : 1;
  for (
    let i = 0, off = 0, rest = 0, v3 = 0;
    i < vertexCount;
    i++, off += stride, rest += 9, v3 += 3
  ) {
    let x = base[rest] as number;
    let y = base[rest + 1] as number;
    let z = base[rest + 2] as number;
    let nx = base[rest + 3] as number;
    let ny = base[rest + 4] as number;
    let nz = base[rest + 5] as number;
    const bx = x * scale;
    const by = y * scale;
    const bz = z * scale;
    const bnx = nx * scale;
    const bny = ny * scale;
    const bnz = nz * scale;
    for (let m = 0; m < activeCount; m++) {
      const w = activeWeights[m] as number;
      const pa = posArrs[m];
      if (pa !== undefined) {
        x += ((pa[v3] as number) - bx) * w;
        y += ((pa[v3 + 1] as number) - by) * w;
        z += ((pa[v3 + 2] as number) - bz) * w;
      }
      const na = normArrs[m];
      if (na !== undefined) {
        nx += ((na[v3] as number) - bnx) * w;
        ny += ((na[v3 + 1] as number) - bny) * w;
        nz += ((na[v3 + 2] as number) - bnz) * w;
      }
    }
    staging[off] = x;
    staging[off + 1] = y;
    staging[off + 2] = z;
    staging[off + 3] = nx;
    staging[off + 4] = ny;
    staging[off + 5] = nz;
  }
  return true;
}

export function applyMorphTargetsToStaging(
  geometry: BufferGeometry,
  weights: readonly number[],
  base: Float32Array,
  staging: Float32Array,
  stride: number,
  vertexCount: number,
): void {
  const positions = geometry.morphAttributes.position;
  const normals = geometry.morphAttributes.normal;
  const colors = geometry.morphAttributes.color;
  if (positions === undefined && colors === undefined) return;
  const relative = geometry.morphTargetsRelative;
  const maxTargets = Math.max(positions?.length ?? 0, colors?.length ?? 0);
  const active = Math.min(weights.length, maxTargets);
  const hasMorphColor = colors !== undefined && colors.length > 0;
  if (
    !hasMorphColor &&
    tryApplyDenseFloat32MorphTargets(
      positions,
      normals,
      weights,
      active,
      relative,
      base,
      staging,
      stride,
      vertexCount,
    )
  ) {
    return;
  }
  for (let i = 0, off = 0, rest = 0; i < vertexCount; i++, off += stride, rest += 9) {
    blendVertexMorphTargets(
      i,
      active,
      weights,
      positions,
      normals,
      colors,
      relative,
      base,
      rest,
      staging,
      off,
      hasMorphColor,
    );
  }
}

export interface PointsBillboardLayout {
  readonly vertices: Float32Array;
  readonly pointCount: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

interface BillboardCameraBasis {
  readonly rnx: number;
  readonly rny: number;
  readonly rnz: number;
  readonly unx: number;
  readonly uny: number;
  readonly unz: number;
  readonly fnx: number;
  readonly fny: number;
  readonly fnz: number;
  readonly camX: number;
  readonly camY: number;
  readonly camZ: number;
  readonly projX: number;
  readonly projY: number;
}

function readNormalizedAxis(
  mat: ArrayLike<number> | undefined,
  col: number,
  defX: number,
  defY: number,
  defZ: number,
): readonly [number, number, number] {
  const x = mat !== undefined ? (mat[col] as number) : defX;
  const y = mat !== undefined ? (mat[col + 1] as number) : defY;
  const z = mat !== undefined ? (mat[col + 2] as number) : defZ;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function extractBillboardCameraBasis(
  cameraWorld: ArrayLike<number> | undefined,
  cameraProj: ArrayLike<number> | undefined,
): BillboardCameraBasis {
  const [rnx, rny, rnz] = readNormalizedAxis(cameraWorld, 0, 1, 0, 0);
  const [unx, uny, unz] = readNormalizedAxis(cameraWorld, 4, 0, 1, 0);
  const [fnx, fny, fnz] = readNormalizedAxis(cameraWorld, 8, 0, 0, 1);
  return {
    rnx,
    rny,
    rnz,
    unx,
    uny,
    unz,
    fnx,
    fny,
    fnz,
    camX: cameraWorld !== undefined ? (cameraWorld[12] as number) : 0,
    camY: cameraWorld !== undefined ? (cameraWorld[13] as number) : 0,
    camZ: cameraWorld !== undefined ? (cameraWorld[14] as number) : 0,
    projX: Math.abs(cameraProj !== undefined ? (cameraProj[0] as number) : 1) || 1,
    projY: Math.abs(cameraProj !== undefined ? (cameraProj[5] as number) : 1) || 1,
  };
}

const QUAD_CORNERS: readonly (readonly [number, number, number, number])[] = [
  [-1, -1, 0, 0],
  [1, -1, 1, 0],
  [1, 1, 1, 1],
  [-1, 1, 0, 1],
];

function emitPointBillboardQuad(
  out: Float32Array,
  pointIndex: number,
  wx: number,
  wy: number,
  wz: number,
  hw: number,
  hh: number,
  basis: BillboardCameraBasis,
  cr: number,
  cg: number,
  cb: number,
  cw: number,
  bMin: [number, number, number],
  bMax: [number, number, number],
): void {
  const rdx = basis.rnx * hw;
  const rdy = basis.rny * hw;
  const rdz = basis.rnz * hw;
  const udx = basis.unx * hh;
  const udy = basis.uny * hh;
  const udz = basis.unz * hh;
  for (let c = 0; c < 4; c++) {
    const corner = QUAD_CORNERS[c] as readonly [number, number, number, number];
    const vx = wx + corner[0] * rdx + corner[1] * udx;
    const vy = wy + corner[0] * rdy + corner[1] * udy;
    const vz = wz + corner[0] * rdz + corner[1] * udz;
    const base = (pointIndex * 4 + c) * 12;
    out[base] = vx;
    out[base + 1] = vy;
    out[base + 2] = vz;
    out[base + 3] = basis.fnx;
    out[base + 4] = basis.fny;
    out[base + 5] = basis.fnz;
    out[base + 6] = corner[2];
    out[base + 7] = corner[3];
    out[base + 8] = cr;
    out[base + 9] = cg;
    out[base + 10] = cb;
    out[base + 11] = cw;
    expandBounds(bMin, bMax, vx, vy, vz);
  }
}

export function packPointsBillboardVertices(
  geometry: BufferGeometry,
  worldMatrix: ArrayLike<number>,
  cameraWorld: ArrayLike<number> | undefined,
  cameraProj: ArrayLike<number> | undefined,
  viewportWidth: number,
  viewportHeight: number,
  pixelRatio: number,
  pointSize: number,
  sizeAttenuation: boolean,
  isOrthographic: boolean,
  reuseBuffer?: Float32Array,
): PointsBillboardLayout | undefined {
  const pos = geometry.getAttribute('position') as ThreeAttribute | undefined;
  if (pos === undefined || pos.count === 0) return undefined;
  const start = Math.max(0, Math.min(pos.count, geometry.drawRange.start));
  const rawCount = Number.isFinite(geometry.drawRange.count) ? geometry.drawRange.count : pos.count;
  const count = Math.max(0, Math.min(pos.count, start + rawCount) - start);
  if (count <= 0) return undefined;

  const col = geometry.getAttribute('color') as ThreeAttribute | undefined;
  const needed = count * 4 * 12;
  const out =
    reuseBuffer !== undefined && reuseBuffer.length === needed
      ? reuseBuffer
      : new Float32Array(needed);

  const basis = extractBillboardCameraBasis(cameraWorld, cameraProj);
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const pxSize = pointSize * Math.max(0.01, pixelRatio);
  const perspAttenHalf = (pointSize / basis.projY) * 0.5;
  const minPixelW = 1.0 / (basis.projX * vw);
  const minPixelH = 1.0 / (basis.projY * vh);
  const invProjW = Math.max(pxSize / (basis.projX * vw), minPixelW);
  const invProjH = Math.max(pxSize / (basis.projY * vh), minPixelH);
  const m = worldMatrix;
  const bMin: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const bMax: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (let p = 0; p < count; p++) {
    const srcIdx = start + p;
    const lx = pos.getX(srcIdx);
    const ly = pos.getY(srcIdx);
    const lz = pos.getZ(srcIdx);
    const wx =
      (m[0] as number) * lx + (m[4] as number) * ly + (m[8] as number) * lz + (m[12] as number);
    const wy =
      (m[1] as number) * lx + (m[5] as number) * ly + (m[9] as number) * lz + (m[13] as number);
    const wz =
      (m[2] as number) * lx + (m[6] as number) * ly + (m[10] as number) * lz + (m[14] as number);
    let hw = invProjW;
    let hh = invProjH;
    if (!isOrthographic) {
      const viewZ = Math.max(
        1e-5,
        (basis.camX - wx) * basis.fnx +
          (basis.camY - wy) * basis.fny +
          (basis.camZ - wz) * basis.fnz,
      );
      hw = sizeAttenuation ? Math.max(perspAttenHalf, minPixelW * viewZ) : invProjW * viewZ;
      hh = sizeAttenuation ? Math.max(perspAttenHalf, minPixelH * viewZ) : invProjH * viewZ;
    }
    const hasCol = col !== undefined;
    emitPointBillboardQuad(
      out,
      p,
      wx,
      wy,
      wz,
      hw,
      hh,
      basis,
      hasCol ? col.getX(srcIdx) : 1,
      hasCol ? col.getY(srcIdx) : 0,
      hasCol ? col.getZ(srcIdx) : 0,
      hasCol ? 2 : 1,
      bMin,
      bMax,
    );
  }
  return { vertices: out, pointCount: count, boundsMin: bMin, boundsMax: bMax };
}

export function buildPointsBillboardIndices(pointCount: number): Uint16Array | Uint32Array {
  const indexCount = pointCount * 6;
  const out = pointCount * 4 <= 65_535 ? new Uint16Array(indexCount) : new Uint32Array(indexCount);
  for (let p = 0; p < pointCount; p++) {
    const v = p * 4;
    const o = p * 6;
    out[o] = v;
    out[o + 1] = v + 1;
    out[o + 2] = v + 2;
    out[o + 3] = v;
    out[o + 4] = v + 2;
    out[o + 5] = v + 3;
  }
  return out;
}
