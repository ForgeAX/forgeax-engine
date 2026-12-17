// Geometry attribute, index, submesh, and morph-target packing for Direct-to-RenderKernel.

import type {
  KernelMeshVertexStreamDesc,
  KernelPrimitiveTopology,
  KernelStandardMeshInput,
  KernelStandardSceneRenderer,
  KernelStandardSubmeshInput,
} from '@forgeax/engine-render-kernel';
import { srgbChannelToLinear } from '@forgeax/engine-types';
import {
  type BufferAttribute,
  type BufferGeometry,
  DynamicDrawUsage,
  type InterleavedBufferAttribute,
  StreamDrawUsage,
} from 'three/src/Three.Core.js';

import type { DirectMeshRefToken } from './direct-asset-cache-gc';
import {
  type CompressedFiveStreamResult,
  type CompressThreeGeometryOptions,
  extractLinearRgbaColors,
  packGeometryFiveStreamsCompressed,
  resolveNativeQuantizedVertexFormat,
} from './direct-geometry-compressed';

export {
  type CompressedFiveStreamResult,
  type CompressThreeGeometryOptions,
  extractLinearRgbaColors,
  packGeometryFiveStreamsCompressed,
  resolveNativeQuantizedVertexFormat,
};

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
  stagingSplitVertices?: Float32Array | undefined;
  splitStreamCount?: number | undefined;
  sharedAttrs?: readonly unknown[] | undefined;
  geoAttrSigId?: number | undefined;
}

export function computeMeshSub0TriCount(record: DirectMeshEntry['record']): number {
  const sub0 = record.submeshes[0];
  const indexCount = sub0 !== undefined ? sub0.indexCount : record.indexCount;
  const triVerts =
    indexCount > 0 ? indexCount : sub0 !== undefined ? sub0.vertexCount : record.vertexCount;
  return (triVerts / 3) | 0;
}

export interface PackedGeometryVerticesResult {
  readonly vertices: Float32Array;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  readonly vertexLayoutId?: number | undefined;
}

function encodeVertexColorAlphaW(alpha: number): number {
  return 3 + Math.max(0, Math.min(1, alpha));
}

function isSrgbColorAttr(attr: ThreeAttribute | undefined): boolean {
  if (attr === undefined) return false;
  const meta = attr as { readonly colorSpace?: string; readonly space?: string };
  return meta.colorSpace === 'srgb' || meta.space === 'srgb';
}

function isDynamicAttrUsage(attr: ThreeAttribute | undefined): boolean {
  if (attr === undefined) return false;
  const usage =
    (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true
      ? (attr as InterleavedBufferAttribute).data.usage
      : (attr as BufferAttribute).usage;
  return usage === DynamicDrawUsage || usage === StreamDrawUsage;
}

export function isDynamicGeometryForSplitStreams(geometry: BufferGeometry): boolean {
  const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
  return (
    isDynamicAttrUsage(attrs.position) ||
    isDynamicAttrUsage(attrs.normal) ||
    isDynamicAttrUsage(attrs.uv) ||
    isDynamicAttrUsage(attrs.tangent) ||
    isDynamicAttrUsage(attrs.color)
  );
}

type MorphAttributesWithTangent = BufferGeometry['morphAttributes'] & {
  readonly tangent?: readonly ThreeAttribute[] | undefined;
};

function readMorphTangents(geometry: BufferGeometry): readonly ThreeAttribute[] | undefined {
  return (geometry.morphAttributes as MorphAttributesWithTangent).tangent;
}

export function hasAnyMorphTargets(geometry: BufferGeometry): boolean {
  const morph = geometry.morphAttributes;
  const tangents = readMorphTangents(geometry);
  return (
    (morph.position !== undefined && morph.position.length > 0) ||
    (morph.normal !== undefined && morph.normal.length > 0) ||
    (tangents !== undefined && tangents.length > 0) ||
    (morph.color !== undefined && morph.color.length > 0)
  );
}

export function resolveInPlaceVertexUpdatePayload(
  existing: DirectMeshEntry,
  packed: PackedGeometryVerticesResult,
): Float32Array | undefined {
  if (existing.record.hasSplitStreams === true) {
    if (
      packed.splitVertexData === undefined ||
      packed.vertexStreams === undefined ||
      existing.splitStreamCount !== packed.vertexStreams.length
    ) {
      return undefined;
    }
    return packed.splitVertexData;
  }
  return packed.vertices;
}

export function splitMeshInputFields(packed: PackedGeometryVerticesResult):
  | (Pick<KernelStandardMeshInput, 'splitVertexData' | 'vertexStreams'> & {
      readonly vertexLayoutId?: number;
    })
  | undefined {
  if (packed.splitVertexData === undefined || packed.vertexStreams === undefined) {
    return undefined;
  }
  return {
    splitVertexData: packed.splitVertexData,
    vertexStreams: packed.vertexStreams,
    ...(packed.vertexLayoutId === undefined ? {} : { vertexLayoutId: packed.vertexLayoutId }),
  };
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
  readonly isFloat16: boolean;
}

const PACK_CHUNK_VERTICES = 1024;
let f16ToF32Lut: Float32Array | undefined;

function getF16ToF32Lut(): Float32Array {
  if (f16ToF32Lut !== undefined) return f16ToF32Lut;
  const lut = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const sign = (h & 0x8000) !== 0 ? -1 : 1;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x3ff;
    if (exp === 0) {
      lut[h] = sign * mant * 2 ** -24;
    } else if (exp === 31) {
      lut[h] = mant === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
    } else {
      lut[h] = sign * (1 + mant / 1024) * 2 ** (exp - 15);
    }
  }
  f16ToF32Lut = lut;
  return lut;
}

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
  const isFloat16 =
    (attr as { readonly isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true;
  const isInterleaved = (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const rawArr = isInterleaved
    ? (attr as InterleavedBufferAttribute).data.array
    : (attr as BufferAttribute).array;
  if (isFloat16) {
    if (!(rawArr instanceof Uint16Array)) return undefined;
  } else if (!isSupportedDenseArray(rawArr)) {
    return undefined;
  }
  const stride = isInterleaved ? (attr as InterleavedBufferAttribute).data.stride : attr.itemSize;
  const offset = isInterleaved ? (attr as InterleavedBufferAttribute).offset : 0;
  const itemSize = attr.itemSize;
  if (minCount > 0 && (minCount - 1) * stride + offset + itemSize > rawArr.length) {
    return undefined;
  }
  if (isFloat16) {
    return { arr: rawArr, stride, offset, itemSize, denom: 1, signedClamp: false, isFloat16: true };
  }
  const { denom, signedClamp } = resolveNormScale(rawArr, attr.normalized === true);
  return { arr: rawArr, stride, offset, itemSize, denom, signedClamp, isFloat16: false };
}

function packCustomAttrSlotF16(
  data: Float32Array,
  dstStep: number,
  dstStart: number,
  count: number,
  view: TypedAttrView,
): void {
  const { arr, stride: srcStride, offset: srcOff, itemSize } = view;
  const lut = getF16ToF32Lut();
  for (let i = 0, dst = dstStart, src = srcOff; i < count; i++, dst += dstStep, src += srcStride) {
    data[dst] = itemSize >= 1 ? (lut[arr[src] as number] as number) : 0;
    data[dst + 1] = itemSize >= 2 ? (lut[arr[src + 1] as number] as number) : 0;
    data[dst + 2] = itemSize >= 3 ? (lut[arr[src + 2] as number] as number) : 0;
    data[dst + 3] = itemSize >= 4 ? (lut[arr[src + 3] as number] as number) : 0;
  }
}

function packCustomAttrSlotUnscaled(
  data: Float32Array,
  dstStep: number,
  dstStart: number,
  count: number,
  view: TypedAttrView,
): void {
  const { arr, stride: srcStride, offset: srcOff, itemSize } = view;
  for (let i = 0, dst = dstStart, src = srcOff; i < count; i++, dst += dstStep, src += srcStride) {
    data[dst] = itemSize >= 1 ? (arr[src] as number) : 0;
    data[dst + 1] = itemSize >= 2 ? (arr[src + 1] as number) : 0;
    data[dst + 2] = itemSize >= 3 ? (arr[src + 2] as number) : 0;
    data[dst + 3] = itemSize >= 4 ? (arr[src + 3] as number) : 0;
  }
}

function packCustomAttrSlotSignedNorm(
  data: Float32Array,
  dstStep: number,
  dstStart: number,
  count: number,
  view: TypedAttrView,
  invDenom: number,
): void {
  const { arr, stride: srcStride, offset: srcOff, itemSize } = view;
  for (let i = 0, dst = dstStart, src = srcOff; i < count; i++, dst += dstStep, src += srcStride) {
    let v0 = itemSize >= 1 ? (arr[src] as number) * invDenom : 0;
    let v1 = itemSize >= 2 ? (arr[src + 1] as number) * invDenom : 0;
    let v2 = itemSize >= 3 ? (arr[src + 2] as number) * invDenom : 0;
    let v3 = itemSize >= 4 ? (arr[src + 3] as number) * invDenom : 0;
    if (v0 < -1) v0 = -1;
    if (v1 < -1) v1 = -1;
    if (v2 < -1) v2 = -1;
    if (v3 < -1) v3 = -1;
    data[dst] = v0;
    data[dst + 1] = v1;
    data[dst + 2] = v2;
    data[dst + 3] = v3;
  }
}

function packCustomAttrSlotUnsignedNorm(
  data: Float32Array,
  dstStep: number,
  dstStart: number,
  count: number,
  view: TypedAttrView,
  invDenom: number,
): void {
  const { arr, stride: srcStride, offset: srcOff, itemSize } = view;
  for (let i = 0, dst = dstStart, src = srcOff; i < count; i++, dst += dstStep, src += srcStride) {
    data[dst] = itemSize >= 1 ? (arr[src] as number) * invDenom : 0;
    data[dst + 1] = itemSize >= 2 ? (arr[src + 1] as number) * invDenom : 0;
    data[dst + 2] = itemSize >= 3 ? (arr[src + 2] as number) * invDenom : 0;
    data[dst + 3] = itemSize >= 4 ? (arr[src + 3] as number) * invDenom : 0;
  }
}

function packCustomAttrSlotTyped(
  data: Float32Array,
  stride: number,
  slotIdx: number,
  count: number,
  view: TypedAttrView,
): void {
  const dstStep = stride * 4;
  const dstStart = slotIdx * 4;
  if (view.isFloat16) {
    packCustomAttrSlotF16(data, dstStep, dstStart, count, view);
    return;
  }
  if (view.denom === 1) {
    packCustomAttrSlotUnscaled(data, dstStep, dstStart, count, view);
    return;
  }
  const invDenom = 1 / view.denom;
  if (view.signedClamp) {
    packCustomAttrSlotSignedNorm(data, dstStep, dstStart, count, view, invDenom);
    return;
  }
  packCustomAttrSlotUnsignedNorm(data, dstStep, dstStart, count, view, invDenom);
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

function writeVertexColorTail(
  out: Float32Array,
  base: number,
  i: number,
  vCol: ThreeAttribute,
  srgb: boolean,
): void {
  const r = vCol.getX(i);
  const g = vCol.getY(i);
  const b = vCol.getZ(i);
  out[base + 8] = srgb ? srgbChannelToLinear(r) : r;
  out[base + 9] = srgb ? srgbChannelToLinear(g) : g;
  out[base + 10] = srgb ? srgbChannelToLinear(b) : b;
  out[base + 11] = vCol.itemSize >= 4 ? encodeVertexColorAlphaW(vCol.getW(i)) : 2;
}

function writeVertexTail(
  out: Float32Array,
  base: number,
  i: number,
  uv: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  vCol: ThreeAttribute | undefined,
  vColSrgb: boolean,
  skinIdx: ThreeAttribute | undefined,
  skinWgt: ThreeAttribute | undefined,
  skinned: boolean,
): void {
  out[base + 6] = uv !== undefined ? uv.getX(i) : 0;
  out[base + 7] = uv !== undefined ? uv.getY(i) : 0;
  if (vCol !== undefined) {
    writeVertexColorTail(out, base, i, vCol, vColSrgb);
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

interface PackedStaticVerticesResult {
  readonly vertices: Float32Array;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
}

function packDenseStaticPosNormUv(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array,
  uvF32: Float32Array,
): PackedStaticVerticesResult {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0, base = 0, i3 = 0, i2 = 0; i < count; i++, base += 12, i3 += 3, i2 += 2) {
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
    out[base + 3] = normF32[i3] as number;
    out[base + 4] = normF32[i3 + 1] as number;
    out[base + 5] = normF32[i3 + 2] as number;
    out[base + 6] = uvF32[i2] as number;
    out[base + 7] = uvF32[i2 + 1] as number;
    out[base + 8] = 0;
    out[base + 9] = 0;
    out[base + 10] = 0;
    out[base + 11] = 0;
  }
  return {
    vertices: out,
    vertexCount: count,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

function packDenseStaticPosNormUvTan4(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array,
  uvF32: Float32Array,
  tanF32: Float32Array,
): PackedStaticVerticesResult {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (
    let i = 0, base = 0, i3 = 0, i2 = 0, i4 = 0;
    i < count;
    i++, base += 12, i3 += 3, i2 += 2, i4 += 4
  ) {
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
    out[base + 3] = normF32[i3] as number;
    out[base + 4] = normF32[i3 + 1] as number;
    out[base + 5] = normF32[i3 + 2] as number;
    out[base + 6] = uvF32[i2] as number;
    out[base + 7] = uvF32[i2 + 1] as number;
    out[base + 8] = tanF32[i4] as number;
    out[base + 9] = tanF32[i4 + 1] as number;
    out[base + 10] = tanF32[i4 + 2] as number;
    out[base + 11] = tanF32[i4 + 3] as number;
  }
  return {
    vertices: out,
    vertexCount: count,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

function packDenseStaticPosNormUvTriCol(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array,
  uvF32: Float32Array,
  triColF32: Float32Array,
): PackedStaticVerticesResult {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0, base = 0, i3 = 0, i2 = 0; i < count; i++, base += 12, i3 += 3, i2 += 2) {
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
    out[base + 3] = normF32[i3] as number;
    out[base + 4] = normF32[i3 + 1] as number;
    out[base + 5] = normF32[i3 + 2] as number;
    out[base + 6] = uvF32[i2] as number;
    out[base + 7] = uvF32[i2 + 1] as number;
    out[base + 8] = triColF32[i3] as number;
    out[base + 9] = triColF32[i3 + 1] as number;
    out[base + 10] = triColF32[i3 + 2] as number;
    out[base + 11] = 2;
  }
  return {
    vertices: out,
    vertexCount: count,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

function packDenseStaticGeneral(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array | undefined,
  uvF32: Float32Array | undefined,
  triColF32: Float32Array | undefined,
  tanF32: Float32Array | undefined,
  tanItemSize: number,
): PackedStaticVerticesResult {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0, base = 0, i3 = 0, i2 = 0; i < count; i++, base += 12, i3 += 3, i2 += 2) {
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
    } else if (tanF32 !== undefined) {
      const it = i * tanItemSize;
      out[base + 8] = tanF32[it] as number;
      out[base + 9] = tanF32[it + 1] as number;
      out[base + 10] = tanF32[it + 2] as number;
      out[base + 11] = tanItemSize >= 4 ? (tanF32[it + 3] as number) : 1;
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

function packDenseStaticVertices(
  out: Float32Array,
  count: number,
  posF32: Float32Array,
  normF32: Float32Array | undefined,
  uvF32: Float32Array | undefined,
  triColF32: Float32Array | undefined,
  tanF32: Float32Array | undefined,
  tanItemSize: number,
): PackedStaticVerticesResult {
  if (normF32 !== undefined && uvF32 !== undefined) {
    if (triColF32 === undefined && tanF32 === undefined) {
      return packDenseStaticPosNormUv(out, count, posF32, normF32, uvF32);
    }
    if (triColF32 === undefined && tanF32 !== undefined && tanItemSize === 4) {
      return packDenseStaticPosNormUvTan4(out, count, posF32, normF32, uvF32, tanF32);
    }
    if (triColF32 !== undefined) {
      return packDenseStaticPosNormUvTriCol(out, count, posF32, normF32, uvF32, triColF32);
    }
  }
  return packDenseStaticGeneral(out, count, posF32, normF32, uvF32, triColF32, tanF32, tanItemSize);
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
  if (skinned || col !== undefined || isSrgbColorAttr(triCol)) return undefined;
  const posF32 = denseFloat32(pos, 3, count);
  if (posF32 === undefined) return undefined;
  const normF32 = denseFloat32(norm, 3, count);
  if (norm !== undefined && normF32 === undefined) return undefined;
  const uvF32 = denseFloat32(uv, 2, count);
  if (uv !== undefined && uvF32 === undefined) return undefined;
  const triColF32 = denseFloat32(triCol, 3, count);
  if (triCol !== undefined && triColF32 === undefined) return undefined;
  let tanF32: Float32Array | undefined;
  let tanItemSize = 0;
  if (triCol === undefined && tan !== undefined) {
    tanItemSize = tan.itemSize;
    if (tanItemSize !== 4 && tanItemSize !== 3) return undefined;
    tanF32 = denseFloat32(tan, tanItemSize, count);
    if (tanF32 === undefined) return undefined;
  }
  return packDenseStaticVertices(
    out,
    count,
    posF32,
    normF32,
    uvF32,
    triColF32,
    tanF32,
    tanItemSize,
  );
}

function packPosChunkF16(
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
  const { arr, stride: sStride, offset: sOff } = pos;
  const lut = getF16ToF32Lut();
  for (
    let i = start, base = start * stride, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    const px = lut[arr[src] as number] as number;
    const py = lut[arr[src + 1] as number] as number;
    const pz = lut[arr[src + 2] as number] as number;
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
  bMin[0] = minX;
  bMin[1] = minY;
  bMin[2] = minZ;
  bMax[0] = maxX;
  bMax[1] = maxY;
  bMax[2] = maxZ;
}

function packPosChunkUnscaled(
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
  const { arr, stride: sStride, offset: sOff } = pos;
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
  bMin[0] = minX;
  bMin[1] = minY;
  bMin[2] = minZ;
  bMax[0] = maxX;
  bMax[1] = maxY;
  bMax[2] = maxZ;
}

function packPosChunkSignedNorm(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  pos: TypedAttrView,
  invDenom: number,
  bMin: [number, number, number],
  bMax: [number, number, number],
): void {
  let minX = bMin[0];
  let minY = bMin[1];
  let minZ = bMin[2];
  let maxX = bMax[0];
  let maxY = bMax[1];
  let maxZ = bMax[2];
  const { arr, stride: sStride, offset: sOff } = pos;
  for (
    let i = start, base = start * stride, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    let px = (arr[src] as number) * invDenom;
    let py = (arr[src + 1] as number) * invDenom;
    let pz = (arr[src + 2] as number) * invDenom;
    if (px < -1) px = -1;
    if (py < -1) py = -1;
    if (pz < -1) pz = -1;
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
  bMin[0] = minX;
  bMin[1] = minY;
  bMin[2] = minZ;
  bMax[0] = maxX;
  bMax[1] = maxY;
  bMax[2] = maxZ;
}

function packPosChunkUnsignedNorm(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  pos: TypedAttrView,
  invDenom: number,
  bMin: [number, number, number],
  bMax: [number, number, number],
): void {
  let minX = bMin[0];
  let minY = bMin[1];
  let minZ = bMin[2];
  let maxX = bMax[0];
  let maxY = bMax[1];
  let maxZ = bMax[2];
  const { arr, stride: sStride, offset: sOff } = pos;
  for (
    let i = start, base = start * stride, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    const px = (arr[src] as number) * invDenom;
    const py = (arr[src + 1] as number) * invDenom;
    const pz = (arr[src + 2] as number) * invDenom;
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
  bMin[0] = minX;
  bMin[1] = minY;
  bMin[2] = minZ;
  bMax[0] = maxX;
  bMax[1] = maxY;
  bMax[2] = maxZ;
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
  if (pos.isFloat16) {
    packPosChunkF16(out, stride, start, end, pos, bMin, bMax);
    return;
  }
  if (pos.denom === 1) {
    packPosChunkUnscaled(out, stride, start, end, pos, bMin, bMax);
    return;
  }
  const invDenom = 1 / pos.denom;
  if (pos.signedClamp) {
    packPosChunkSignedNorm(out, stride, start, end, pos, invDenom, bMin, bMax);
    return;
  }
  packPosChunkUnsignedNorm(out, stride, start, end, pos, invDenom, bMin, bMax);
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
  const { arr, stride: sStride, offset: sOff, denom, signedClamp, isFloat16 } = view;
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = lut[arr[src] as number] as number;
      out[base + 1] = lut[arr[src + 1] as number] as number;
      out[base + 2] = lut[arr[src + 2] as number] as number;
    }
    return;
  }
  if (denom === 1) {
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
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      let v0 = (arr[src] as number) * invDenom;
      let v1 = (arr[src + 1] as number) * invDenom;
      let v2 = (arr[src + 2] as number) * invDenom;
      if (v0 < -1) v0 = -1;
      if (v1 < -1) v1 = -1;
      if (v2 < -1) v2 = -1;
      out[base] = v0;
      out[base + 1] = v1;
      out[base + 2] = v2;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = (arr[src] as number) * invDenom;
    out[base + 1] = (arr[src + 1] as number) * invDenom;
    out[base + 2] = (arr[src + 2] as number) * invDenom;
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
  const { arr, stride: sStride, offset: sOff, denom, signedClamp, isFloat16 } = view;
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = lut[arr[src] as number] as number;
      out[base + 1] = lut[arr[src + 1] as number] as number;
    }
    return;
  }
  if (denom === 1) {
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
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      let v0 = (arr[src] as number) * invDenom;
      let v1 = (arr[src + 1] as number) * invDenom;
      if (v0 < -1) v0 = -1;
      if (v1 < -1) v1 = -1;
      out[base] = v0;
      out[base + 1] = v1;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = (arr[src] as number) * invDenom;
    out[base + 1] = (arr[src + 1] as number) * invDenom;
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
  const { arr, stride: sStride, offset: sOff, itemSize, denom, signedClamp, isFloat16 } = view;
  const hasW = itemSize >= 4;
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = lut[arr[src] as number] as number;
      out[base + 1] = lut[arr[src + 1] as number] as number;
      out[base + 2] = lut[arr[src + 2] as number] as number;
      out[base + 3] = hasW ? (lut[arr[src + 3] as number] as number) : defW;
    }
    return;
  }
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
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (
      let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
      i < end;
      i++, base += stride, src += sStride
    ) {
      let v0 = (arr[src] as number) * invDenom;
      let v1 = (arr[src + 1] as number) * invDenom;
      let v2 = (arr[src + 2] as number) * invDenom;
      let v3 = hasW ? (arr[src + 3] as number) * invDenom : defW;
      if (v0 < -1) v0 = -1;
      if (v1 < -1) v1 = -1;
      if (v2 < -1) v2 = -1;
      if (hasW && v3 < -1) v3 = -1;
      out[base] = v0;
      out[base + 1] = v1;
      out[base + 2] = v2;
      out[base + 3] = v3;
    }
    return;
  }
  for (
    let i = start, base = start * stride + dstOff, src = start * sStride + sOff;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = (arr[src] as number) * invDenom;
    out[base + 1] = (arr[src + 1] as number) * invDenom;
    out[base + 2] = (arr[src + 2] as number) * invDenom;
    out[base + 3] = hasW ? (arr[src + 3] as number) * invDenom : defW;
  }
}

function packLineColorAlphaChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  colView: TypedAttrView,
): void {
  const { arr, stride: sStride, offset: sOff, itemSize, denom, signedClamp, isFloat16 } = colView;
  if (itemSize < 4) {
    for (let i = start, base = start * stride + 8; i < end; i++, base += stride) {
      out[base] = 1;
      out[base + 3] = -1;
    }
    return;
  }
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (
      let i = start, base = start * stride + 8, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = lut[arr[src] as number] as number;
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
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (
      let i = start, base = start * stride + 8, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      let v = (arr[src] as number) * invDenom;
      if (v < -1) v = -1;
      out[base] = v;
      out[base + 3] = -1;
    }
    return;
  }
  for (
    let i = start, base = start * stride + 8, src = start * sStride + sOff + 3;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = (arr[src] as number) * invDenom;
    out[base + 3] = -1;
  }
}

function decodeSrgbVec3Chunk(
  out: Float32Array,
  stride: number,
  dstOff: number,
  start: number,
  end: number,
): void {
  for (let i = start, base = start * stride + dstOff; i < end; i++, base += stride) {
    out[base] = srgbChannelToLinear(out[base] as number);
    out[base + 1] = srgbChannelToLinear(out[base + 1] as number);
    out[base + 2] = srgbChannelToLinear(out[base + 2] as number);
  }
}

function packTriColorAlphaWChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  triColView: TypedAttrView,
): void {
  const {
    arr,
    stride: sStride,
    offset: sOff,
    itemSize,
    denom,
    signedClamp,
    isFloat16,
  } = triColView;
  if (itemSize < 4) {
    for (let i = start, base = start * stride + 11; i < end; i++, base += stride) {
      out[base] = 2;
    }
    return;
  }
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (
      let i = start, base = start * stride + 11, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = encodeVertexColorAlphaW(lut[arr[src] as number] as number);
    }
    return;
  }
  if (denom === 1) {
    for (
      let i = start, base = start * stride + 11, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      out[base] = encodeVertexColorAlphaW(arr[src] as number);
    }
    return;
  }
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (
      let i = start, base = start * stride + 11, src = start * sStride + sOff + 3;
      i < end;
      i++, base += stride, src += sStride
    ) {
      let a = (arr[src] as number) * invDenom;
      if (a < -1) a = -1;
      out[base] = encodeVertexColorAlphaW(a);
    }
    return;
  }
  for (
    let i = start, base = start * stride + 11, src = start * sStride + sOff + 3;
    i < end;
    i++, base += stride, src += sStride
  ) {
    out[base] = encodeVertexColorAlphaW((arr[src] as number) * invDenom);
  }
}

function packColorTailChunk(
  out: Float32Array,
  stride: number,
  start: number,
  end: number,
  tanView: TypedAttrView | undefined,
  triColView: TypedAttrView | undefined,
  triColSrgb: boolean,
  colView: TypedAttrView | undefined,
): void {
  if (triColView !== undefined) {
    packVec3Chunk(out, stride, 8, start, end, triColView, 0, 0, 0);
    if (triColSrgb) decodeSrgbVec3Chunk(out, stride, 8, start, end);
    packTriColorAlphaWChunk(out, stride, start, end, triColView);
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
  const colSrgb = isSrgbColorAttr(col);
  const triColSrgb = isSrgbColorAttr(triCol);
  for (let start = 0; start < count; start += PACK_CHUNK_VERTICES) {
    const end = Math.min(count, start + PACK_CHUNK_VERTICES);
    packPosChunk(out, stride, start, end, posR.view, bMin, bMax);
    packVec3Chunk(out, stride, 3, start, end, colR.view ?? normR.view, 0, 0, 0);
    if (colSrgb && colR.view !== undefined) decodeSrgbVec3Chunk(out, stride, 3, start, end);
    packVec2Chunk(out, stride, 6, start, end, uvR.view);
    packColorTailChunk(out, stride, start, end, tanR.view, triColR.view, triColSrgb, colR.view);
    if (skinned) {
      packVec4Chunk(out, stride, 12, start, end, skinIdxR.view, 0);
      packVec4Chunk(out, stride, 16, start, end, skinWgtR.view, 0);
    }
  }
  return { vertices: out, vertexCount: count, boundsMin: bMin, boundsMax: bMax };
}

function writeSplitColorAlphaTyped(
  split: Float32Array,
  colBase: number,
  count: number,
  view: TypedAttrView,
): void {
  const { arr, stride: sStride, offset: sOff, denom, signedClamp, isFloat16 } = view;
  if (isFloat16) {
    const lut = getF16ToF32Lut();
    for (let v = 0, dst = colBase + 3, src = sOff + 3; v < count; v++, dst += 4, src += sStride) {
      split[dst] = lut[arr[src] as number] as number;
    }
    return;
  }
  if (denom === 1) {
    for (let v = 0, dst = colBase + 3, src = sOff + 3; v < count; v++, dst += 4, src += sStride) {
      split[dst] = arr[src] as number;
    }
    return;
  }
  const invDenom = 1 / denom;
  if (signedClamp) {
    for (let v = 0, dst = colBase + 3, src = sOff + 3; v < count; v++, dst += 4, src += sStride) {
      let a = (arr[src] as number) * invDenom;
      if (a < -1) a = -1;
      split[dst] = a;
    }
    return;
  }
  for (let v = 0, dst = colBase + 3, src = sOff + 3; v < count; v++, dst += 4, src += sStride) {
    split[dst] = (arr[src] as number) * invDenom;
  }
}

function writeSplitColorAlpha(
  split: Float32Array,
  colBase: number,
  count: number,
  triCol: ThreeAttribute,
): void {
  const typed = resolveTypedAttr(triCol, count);
  if (typed !== undefined && typed.itemSize >= 4) {
    writeSplitColorAlphaTyped(split, colBase, count, typed);
    return;
  }
  for (let v = 0, dst = colBase + 3; v < count; v++, dst += 4) {
    split[dst] = triCol.getW(v);
  }
}

function packSplitStaticThreeMeshStreams(
  base12: Float32Array,
  vertexCount: number,
  triCol: ThreeAttribute | undefined,
  reuseSplitBuffer?: Float32Array,
): {
  readonly splitVertexData: Float32Array;
  readonly vertexStreams: readonly KernelMeshVertexStreamDesc[];
} {
  const hasColor = triCol !== undefined;
  const needed = vertexCount * (hasColor ? 16 : 12);
  const split =
    reuseSplitBuffer !== undefined && reuseSplitBuffer.length === needed
      ? reuseSplitBuffer
      : new Float32Array(needed);
  const posBase = 0;
  const ntBase = vertexCount * 3;
  const uvBase = vertexCount * 10;
  const colBase = vertexCount * 12;
  for (let v = 0; v < vertexCount; v++) {
    const src = v * 12;
    const pDst = posBase + v * 3;
    split[pDst] = base12[src] as number;
    split[pDst + 1] = base12[src + 1] as number;
    split[pDst + 2] = base12[src + 2] as number;
    const ntDst = ntBase + v * 7;
    split[ntDst] = base12[src + 3] as number;
    split[ntDst + 1] = base12[src + 4] as number;
    split[ntDst + 2] = base12[src + 5] as number;
    split[ntDst + 3] = base12[src + 8] as number;
    split[ntDst + 4] = base12[src + 9] as number;
    split[ntDst + 5] = base12[src + 10] as number;
    split[ntDst + 6] = base12[src + 11] as number;
    const uvDst = uvBase + v * 2;
    split[uvDst] = base12[src + 6] as number;
    split[uvDst + 1] = base12[src + 7] as number;
    if (hasColor) {
      const cDst = colBase + v * 4;
      split[cDst] = base12[src + 8] as number;
      split[cDst + 1] = base12[src + 9] as number;
      split[cDst + 2] = base12[src + 10] as number;
      split[cDst + 3] = 1;
    }
  }
  if (triCol !== undefined && triCol.itemSize >= 4) {
    writeSplitColorAlpha(split, colBase, vertexCount, triCol);
  }
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: vertexCount * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: vertexCount * 12,
      size: vertexCount * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: vertexCount * 40,
      size: vertexCount * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
  ];
  if (hasColor) {
    streams.push({
      offset: vertexCount * 48,
      size: vertexCount * 16,
      arrayStride: 16,
      attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
    });
  }
  return { splitVertexData: split, vertexStreams: streams };
}

function finalizePackedGeometry(
  packed: PackedStaticVerticesResult,
  emitSplit: boolean,
  triCol: ThreeAttribute | undefined,
  reuseSplitBuffer: Float32Array | undefined,
): PackedGeometryVerticesResult {
  if (!emitSplit || packed.vertexCount <= 0) return packed;
  const split = packSplitStaticThreeMeshStreams(
    packed.vertices,
    packed.vertexCount,
    triCol,
    reuseSplitBuffer,
  );
  return { ...packed, ...split };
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

function packVerticesByGetter(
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
): PackedStaticVerticesResult {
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
  const colSrgb = isSrgbColorAttr(col);
  const triColSrgb = isSrgbColorAttr(triCol);
  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    expandBounds(bMin, bMax, px, py, pz);

    const nSrc = col ?? norm;
    const nx = nSrc !== undefined ? nSrc.getX(i) : 0;
    const ny = nSrc !== undefined ? nSrc.getY(i) : 0;
    const nz = nSrc !== undefined ? nSrc.getZ(i) : 0;
    out[base + 3] = colSrgb ? srgbChannelToLinear(nx) : nx;
    out[base + 4] = colSrgb ? srgbChannelToLinear(ny) : ny;
    out[base + 5] = colSrgb ? srgbChannelToLinear(nz) : nz;
    writeVertexTail(out, base, i, uv, tan, triCol, triColSrgb, skinIdx, skinWgt, skinned);
    if (col !== undefined) {
      out[base + 8] = col.itemSize >= 4 ? col.getW(i) : 1;
      out[base + 11] = -1;
    }
  }
  return { vertices: out, vertexCount: count, boundsMin: bMin, boundsMax: bMax };
}

export function packGeometryVertices(
  geometry: BufferGeometry,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
  reuseBuffer?: Float32Array,
  uvChannel = 0,
  allowSplitStreams = true,
  reuseSplitBuffer?: Float32Array,
  allowCompressedStreams = false,
): PackedGeometryVerticesResult {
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
  const emitSplit =
    allowSplitStreams &&
    !skinned &&
    primitiveTopology === 'triangle-list' &&
    !isDynamicGeometryForSplitStreams(geometry);

  const count = pos.count;
  const needed = count * stride;
  const out =
    reuseBuffer !== undefined && reuseBuffer.length === needed
      ? reuseBuffer
      : new Float32Array(needed);

  const packed =
    tryPackDenseStaticVertices(out, count, skinned, col, tan, pos, norm, uv, triCol) ??
    tryPackTypedVertices(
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
    ) ??
    packVerticesByGetter(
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
  if (
    allowCompressedStreams &&
    allowSplitStreams &&
    primitiveTopology === 'triangle-list' &&
    !isDynamicGeometryForSplitStreams(geometry) &&
    packed.vertexCount > 0
  ) {
    const compressed = packGeometryFiveStreamsCompressed(geometry, skinned, {
      uvChannel,
      preserveQuantizedStreams: true,
    });
    return {
      ...packed,
      splitVertexData: compressed.float32View,
      vertexStreams: compressed.vertexStreams,
      vertexLayoutId: compressed.vertexLayoutId,
    };
  }
  return finalizePackedGeometry(packed, emitSplit, triCol, reuseSplitBuffer);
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

export function buildUploadMeshSubmeshes(
  geometry: BufferGeometry,
  vertexCount: number,
  indexCount: number,
  grouped: boolean,
  closeLineLoop: boolean,
  wireframe: boolean,
): KernelStandardSubmeshInput[] {
  if (closeLineLoop || wireframe) {
    return [
      {
        firstIndex: 0,
        indexCount,
        baseVertex: 0,
        firstVertex: 0,
        vertexCount,
      },
    ];
  }
  return buildGeometrySubmeshes(geometry, vertexCount, indexCount, grouped);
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
  const base = new Float32Array(count * 10);
  for (let i = 0; i < count; i++) {
    const src = i * stride;
    const dst = i * 10;
    for (let lane = 0; lane < 6; lane++) base[dst + lane] = vertices[src + lane] as number;
    base[dst + 6] = vertices[src + 8] as number;
    base[dst + 7] = vertices[src + 9] as number;
    base[dst + 8] = vertices[src + 10] as number;
    base[dst + 9] = vertices[src + 11] as number;
  }
  return base;
}

function blendVertexColorMorph(
  i: number,
  active: number,
  weights: readonly number[],
  colors: readonly ThreeAttribute[],
  scale: number,
  base: Float32Array,
  rest: number,
  baseStride: number,
  staging: Float32Array,
  off: number,
): void {
  const hasBaseSlotW = baseStride >= 10;
  const baseW = hasBaseSlotW ? (base[rest + 9] as number) : 2;
  const hasBaseCol = !hasBaseSlotW || baseW > 1.5;
  let cr = hasBaseCol ? (base[rest + 6] as number) : 1;
  let cg = hasBaseCol ? (base[rest + 7] as number) : 1;
  let cb = hasBaseCol ? (base[rest + 8] as number) : 1;
  let hasAlpha = hasBaseSlotW && baseW >= 2.5;
  let ca = hasAlpha ? baseW - 3 : 1;
  const bcr = cr * scale;
  const bcg = cg * scale;
  const bcb = cb * scale;
  const bca = ca * scale;
  for (let m = 0; m < active; m++) {
    const w = weights[m] ?? 0;
    if (w === 0) continue;
    const color = colors[m];
    if (color === undefined || i >= color.count) continue;
    cr = Math.fround(cr + (color.getX(i) - bcr) * w);
    cg = Math.fround(cg + (color.getY(i) - bcg) * w);
    cb = Math.fround(cb + (color.getZ(i) - bcb) * w);
    if (color.itemSize >= 4) {
      hasAlpha = true;
      ca = Math.fround(ca + (color.getW(i) - bca) * w);
    }
  }
  staging[off + 8] = cr;
  staging[off + 9] = cg;
  staging[off + 10] = cb;
  staging[off + 11] = hasAlpha ? encodeVertexColorAlphaW(ca) : 2;
}

function blendVertexTangentMorph(
  i: number,
  active: number,
  weights: readonly number[],
  tangents: readonly ThreeAttribute[],
  scale: number,
  base: Float32Array,
  rest: number,
  baseStride: number,
  staging: Float32Array,
  off: number,
): void {
  const baseW = baseStride >= 10 ? (base[rest + 9] as number) : (staging[off + 11] as number);
  // Words 8..11 hold vertex colors when w > 1.5; do not overwrite vertex color with tangent morphs.
  if (baseW > 1.5) return;
  let tx = baseStride >= 10 ? (base[rest + 6] as number) : (staging[off + 8] as number);
  let ty = baseStride >= 10 ? (base[rest + 7] as number) : (staging[off + 9] as number);
  let tz = baseStride >= 10 ? (base[rest + 8] as number) : (staging[off + 10] as number);
  const btx = tx * scale;
  const bty = ty * scale;
  const btz = tz * scale;
  for (let m = 0; m < active; m++) {
    const w = weights[m] ?? 0;
    if (w === 0) continue;
    const tangent = tangents[m];
    if (tangent === undefined || i >= tangent.count) continue;
    tx = Math.fround(tx + (tangent.getX(i) - btx) * w);
    ty = Math.fround(ty + (tangent.getY(i) - bty) * w);
    tz = Math.fround(tz + (tangent.getZ(i) - btz) * w);
  }
  staging[off + 8] = tx;
  staging[off + 9] = ty;
  staging[off + 10] = tz;
  staging[off + 11] = baseW !== 0 ? baseW : 1;
}

function blendVertexMorphTargets(
  i: number,
  active: number,
  weights: readonly number[],
  positions: readonly ThreeAttribute[] | undefined,
  normals: readonly ThreeAttribute[] | undefined,
  tangents: readonly ThreeAttribute[] | undefined,
  colors: readonly ThreeAttribute[] | undefined,
  relative: boolean,
  base: Float32Array,
  rest: number,
  baseStride: number,
  staging: Float32Array,
  off: number,
): void {
  let x = base[rest] as number,
    y = base[rest + 1] as number,
    z = base[rest + 2] as number;
  let nx = base[rest + 3] as number,
    ny = base[rest + 4] as number,
    nz = base[rest + 5] as number;
  const scale = relative ? 0 : 1;
  const bx = x * scale,
    by = y * scale,
    bz = z * scale;
  const bnx = nx * scale,
    bny = ny * scale,
    bnz = nz * scale;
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
  }
  staging[off] = x;
  staging[off + 1] = y;
  staging[off + 2] = z;
  staging[off + 3] = nx;
  staging[off + 4] = ny;
  staging[off + 5] = nz;
  if (colors !== undefined && colors.length > 0) {
    blendVertexColorMorph(i, active, weights, colors, scale, base, rest, baseStride, staging, off);
  } else if (tangents !== undefined && tangents.length > 0) {
    blendVertexTangentMorph(
      i,
      active,
      weights,
      tangents,
      scale,
      base,
      rest,
      baseStride,
      staging,
      off,
    );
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
  baseStride: number,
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
    i++, off += stride, rest += baseStride, v3 += 3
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
  const tangents = readMorphTangents(geometry);
  const colors = geometry.morphAttributes.color;
  const maxTargets = Math.max(
    positions?.length ?? 0,
    normals?.length ?? 0,
    tangents?.length ?? 0,
    colors?.length ?? 0,
  );
  if (maxTargets === 0) return;
  const relative = geometry.morphTargetsRelative;
  const active = Math.min(weights.length, maxTargets);
  const baseStride = base.length >= vertexCount * 10 ? 10 : 9;
  const hasMorphColor = colors !== undefined && colors.length > 0;
  const hasMorphTangent = tangents !== undefined && tangents.length > 0;
  if (
    !hasMorphColor &&
    !hasMorphTangent &&
    tryApplyDenseFloat32MorphTargets(
      positions,
      normals,
      weights,
      active,
      relative,
      base,
      baseStride,
      staging,
      stride,
      vertexCount,
    )
  ) {
    return;
  }
  for (let i = 0, off = 0, rest = 0; i < vertexCount; i++, off += stride, rest += baseStride) {
    blendVertexMorphTargets(
      i,
      active,
      weights,
      positions,
      normals,
      tangents,
      colors,
      relative,
      base,
      rest,
      baseStride,
      staging,
      off,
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

function readPointBillboardColor(
  col: ThreeAttribute | undefined,
  srcIdx: number,
  colSrgb: boolean,
): readonly [number, number, number, number] {
  if (col === undefined) return [1, 0, 0, 1];
  const r = col.getX(srcIdx);
  const g = col.getY(srcIdx);
  const b = col.getZ(srcIdx);
  return [
    colSrgb ? srgbChannelToLinear(r) : r,
    colSrgb ? srgbChannelToLinear(g) : g,
    colSrgb ? srgbChannelToLinear(b) : b,
    col.itemSize >= 4 ? encodeVertexColorAlphaW(col.getW(srcIdx)) : 2,
  ];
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
  const colSrgb = isSrgbColorAttr(col);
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
    const [cr, cg, cb, cw] = readPointBillboardColor(col, srcIdx, colSrgb);
    emitPointBillboardQuad(out, p, wx, wy, wz, hw, hh, basis, cr, cg, cb, cw, bMin, bMax);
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
