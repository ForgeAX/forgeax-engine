// Wave E canonical 5-stream compressed geometry packers (24B static, 40B static+color, 36B skinned),
// @location(13) RGBA COLOR_0.a preservation, @location(6..12) multi-UV streams, and native
// Float16 / KHR_mesh_quantization WebGPU vertex stream preservation for Three.js BufferGeometry.

import {
  type KernelMeshVertexStreamDesc,
  packFiveStreamSkinned36B,
  packFiveStreamStatic24B,
  STANDARD_VERTEX_LOCATIONS,
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '@forgeax/engine-render-kernel';
import { srgbChannelToLinear } from '@forgeax/engine-types';
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
} from 'three/src/Three.Core.js';

type ReadableThreeAttr = BufferAttribute | InterleavedBufferAttribute;

export interface CompressedFiveStreamResult {
  readonly data: Uint8Array;
  readonly float32View: Float32Array;
  readonly vertexStreams: readonly KernelMeshVertexStreamDesc[];
  readonly vertexLayoutId: number;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
}

export interface CompressThreeGeometryOptions {
  readonly uvChannel?: number | undefined;
  /** When true, preserves native 4-byte-aligned Float16 / KHR_mesh_quantization UV & color streams. */
  readonly preserveQuantizedStreams?: boolean | undefined;
}

const SECONDARY_UV_LOCATIONS = [
  STANDARD_VERTEX_LOCATIONS.uv1,
  STANDARD_VERTEX_LOCATIONS.uv2,
  STANDARD_VERTEX_LOCATIONS.uv3,
  STANDARD_VERTEX_LOCATIONS.uv4,
  STANDARD_VERTEX_LOCATIONS.uv5,
  STANDARD_VERTEX_LOCATIONS.uv6,
  STANDARD_VERTEX_LOCATIONS.uv7,
] as const;

function isSrgbAttr(attr: ReadableThreeAttr | undefined): boolean {
  if (attr === undefined) return false;
  const meta = attr as { readonly colorSpace?: string; readonly space?: string };
  return meta.colorSpace === 'srgb' || meta.space === 'srgb';
}

function isFloat16Attr(attr: ReadableThreeAttr): boolean {
  return (
    (attr as { readonly isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true
  );
}

function rawTypedArrayOf(attr: ReadableThreeAttr): ArrayBufferView | undefined {
  const isInterleaved = (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const arr = isInterleaved
    ? (attr as InterleavedBufferAttribute).data.array
    : (attr as BufferAttribute).array;
  return ArrayBuffer.isView(arr) ? arr : undefined;
}

/**
 * Maps a Three.js `Float16BufferAttribute` or `KHR_mesh_quantization` `Int16`/`Uint16`/`Int8`/`Uint8`
 * attribute to its native 4-byte-aligned WebGPU `GPUVertexFormat` when lossless direct GPU upload applies.
 */
function resolve16BitVertexFormat(
  arr: unknown,
  itemSize: number,
  norm: boolean,
): GPUVertexFormat | undefined {
  if (arr instanceof Uint16Array) {
    if (itemSize === 2) return norm ? 'unorm16x2' : 'uint16x2';
    return itemSize >= 3 ? (norm ? 'unorm16x4' : 'uint16x4') : undefined;
  }
  if (arr instanceof Int16Array) {
    if (itemSize === 2) return norm ? 'snorm16x2' : 'sint16x2';
    return itemSize >= 3 ? (norm ? 'snorm16x4' : 'sint16x4') : undefined;
  }
  return undefined;
}

function resolve8BitVertexFormat(
  arr: unknown,
  itemSize: number,
  norm: boolean,
): GPUVertexFormat | undefined {
  if (itemSize < 3) return undefined;
  if (arr instanceof Uint8Array || arr instanceof Uint8ClampedArray) {
    return norm ? 'unorm8x4' : 'uint8x4';
  }
  return arr instanceof Int8Array ? (norm ? 'snorm8x4' : 'sint8x4') : undefined;
}

export function resolveNativeQuantizedVertexFormat(
  attr: ReadableThreeAttr | undefined,
): GPUVertexFormat | undefined {
  if (attr === undefined) return undefined;
  const itemSize = attr.itemSize;
  if (isFloat16Attr(attr)) {
    return itemSize === 2 ? 'float16x2' : itemSize >= 3 ? 'float16x4' : undefined;
  }
  const arr = rawTypedArrayOf(attr);
  const norm = attr.normalized === true;
  return (
    resolve16BitVertexFormat(arr, itemSize, norm) ?? resolve8BitVertexFormat(arr, itemSize, norm)
  );
}

function readRawElement(attr: ReadableThreeAttr, vertexIdx: number, compIdx: number): number {
  const isInterleaved = (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const arr = (
    isInterleaved
      ? (attr as InterleavedBufferAttribute).data.array
      : (attr as BufferAttribute).array
  ) as ArrayLike<number>;
  const stride = isInterleaved ? (attr as InterleavedBufferAttribute).data.stride : attr.itemSize;
  const offset = isInterleaved ? (attr as InterleavedBufferAttribute).offset : 0;
  return arr[vertexIdx * stride + offset + compIdx] ?? 0;
}

function packQuantized16x2Bytes(attr: ReadableThreeAttr, count: number): Uint8Array {
  const out = new Uint8Array(count * 4);
  const u16 = new Uint16Array(out.buffer);
  for (let i = 0; i < count; i++) {
    u16[i * 2] = readRawElement(attr, i, 0) & 0xffff;
    u16[i * 2 + 1] = (attr.itemSize >= 2 ? readRawElement(attr, i, 1) : 0) & 0xffff;
  }
  return out;
}

function packQuantized16x4Bytes(
  attr: ReadableThreeAttr,
  count: number,
  defaultW: number,
): Uint8Array {
  const out = new Uint8Array(count * 8);
  const u16 = new Uint16Array(out.buffer);
  const hasW = attr.itemSize >= 4;
  for (let i = 0; i < count; i++) {
    const base = i * 4;
    u16[base] = readRawElement(attr, i, 0) & 0xffff;
    u16[base + 1] = (attr.itemSize >= 2 ? readRawElement(attr, i, 1) : 0) & 0xffff;
    u16[base + 2] = (attr.itemSize >= 3 ? readRawElement(attr, i, 2) : 0) & 0xffff;
    u16[base + 3] = (hasW ? readRawElement(attr, i, 3) : defaultW) & 0xffff;
  }
  return out;
}

function packQuantized8x4Bytes(
  attr: ReadableThreeAttr,
  count: number,
  defaultW: number,
): Uint8Array {
  const out = new Uint8Array(count * 4);
  const hasW = attr.itemSize >= 4;
  for (let i = 0; i < count; i++) {
    const base = i * 4;
    out[base] = readRawElement(attr, i, 0) & 0xff;
    out[base + 1] = (attr.itemSize >= 2 ? readRawElement(attr, i, 1) : 0) & 0xff;
    out[base + 2] = (attr.itemSize >= 3 ? readRawElement(attr, i, 2) : 0) & 0xff;
    out[base + 3] = (hasW ? readRawElement(attr, i, 3) : defaultW) & 0xff;
  }
  return out;
}

/**
 * Extracts full 4-component `@location(13)` `COLOR_0` (`rgb + alpha`) into a linear `Float32Array`,
 * decoding `srgb` RGB channels while keeping `COLOR_0.a` strictly linear (`1.0` when `itemSize < 4`).
 */
export function extractLinearRgbaColors(
  colorAttr: ReadableThreeAttr | undefined,
  count: number,
): Float32Array | undefined {
  if (colorAttr === undefined || count <= 0) return undefined;
  const out = new Float32Array(count * 4);
  const decodeSrgb = isSrgbAttr(colorAttr);
  const hasAlpha = colorAttr.itemSize >= 4;
  for (let i = 0; i < count; i++) {
    let r = colorAttr.getX(i);
    let g = colorAttr.itemSize >= 2 ? colorAttr.getY(i) : 0;
    let b = colorAttr.itemSize >= 3 ? colorAttr.getZ(i) : 0;
    if (decodeSrgb) {
      r = srgbChannelToLinear(r);
      g = srgbChannelToLinear(g);
      b = srgbChannelToLinear(b);
    }
    const a = hasAlpha ? Math.max(0, Math.min(1, colorAttr.getW(i))) : 1;
    const dst = i * 4;
    out[dst] = r;
    out[dst + 1] = g;
    out[dst + 2] = b;
    out[dst + 3] = a;
  }
  return out;
}

function buildCleanCanonicalInterleaved(
  geometry: BufferGeometry,
  skinned: boolean,
  uvChannel: number,
): {
  readonly interleaved: Float32Array;
  readonly count: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
} {
  const pos = geometry.getAttribute('position') as ReadableThreeAttr | undefined;
  const stride = skinned ? 20 : 12;
  if (pos === undefined || pos.count <= 0) {
    return {
      interleaved: new Float32Array(stride),
      count: 0,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
    };
  }
  const count = pos.count;
  const norm = geometry.getAttribute('normal') as ReadableThreeAttr | undefined;
  const uvName = uvChannel > 0 ? `uv${uvChannel}` : 'uv';
  const uv = geometry.getAttribute(uvName) as ReadableThreeAttr | undefined;
  const tan = geometry.getAttribute('tangent') as ReadableThreeAttr | undefined;
  const skinIdx = skinned
    ? (geometry.getAttribute('skinIndex') as ReadableThreeAttr | undefined)
    : undefined;
  const skinWgt = skinned
    ? (geometry.getAttribute('skinWeight') as ReadableThreeAttr | undefined)
    : undefined;
  const out = new Float32Array(count * stride);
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
  writeCleanCanonicalVertices(out, stride, count, pos, norm, uv, tan, skinIdx, skinWgt, bMin, bMax);
  return { interleaved: out, count, boundsMin: bMin, boundsMax: bMax };
}

function writeCleanCanonicalVertices(
  out: Float32Array,
  stride: number,
  count: number,
  pos: ReadableThreeAttr,
  norm: ReadableThreeAttr | undefined,
  uv: ReadableThreeAttr | undefined,
  tan: ReadableThreeAttr | undefined,
  skinIdx: ReadableThreeAttr | undefined,
  skinWgt: ReadableThreeAttr | undefined,
  bMin: [number, number, number],
  bMax: [number, number, number],
): void {
  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    if (px < bMin[0]) bMin[0] = px;
    if (py < bMin[1]) bMin[1] = py;
    if (pz < bMin[2]) bMin[2] = pz;
    if (px > bMax[0]) bMax[0] = px;
    if (py > bMax[1]) bMax[1] = py;
    if (pz > bMax[2]) bMax[2] = pz;
    out[base + 3] = norm !== undefined ? norm.getX(i) : 0;
    out[base + 4] = norm !== undefined ? norm.getY(i) : 0;
    out[base + 5] = norm !== undefined ? norm.getZ(i) : 1;
    out[base + 6] = uv !== undefined ? uv.getX(i) : 0;
    out[base + 7] = uv !== undefined ? uv.getY(i) : 0;
    out[base + 8] = tan !== undefined ? tan.getX(i) : 1;
    out[base + 9] = tan !== undefined ? tan.getY(i) : 0;
    out[base + 10] = tan !== undefined ? tan.getZ(i) : 0;
    out[base + 11] = tan !== undefined && tan.itemSize >= 4 ? tan.getW(i) : 1;
    if (stride === 20) {
      writeSkinnedJointsAndWeights(out, base, i, skinIdx, skinWgt);
    }
  }
}

function writeSkinnedJointsAndWeights(
  out: Float32Array,
  base: number,
  i: number,
  skinIdx: ReadableThreeAttr | undefined,
  skinWgt: ReadableThreeAttr | undefined,
): void {
  out[base + 12] = skinIdx !== undefined ? skinIdx.getX(i) : 0;
  out[base + 13] = skinIdx !== undefined ? skinIdx.getY(i) : 0;
  out[base + 14] = skinIdx !== undefined ? skinIdx.getZ(i) : 0;
  out[base + 15] = skinIdx !== undefined ? skinIdx.getW(i) : 0;
  out[base + 16] = skinWgt !== undefined ? skinWgt.getX(i) : 1;
  out[base + 17] = skinWgt !== undefined ? skinWgt.getY(i) : 0;
  out[base + 18] = skinWgt !== undefined ? skinWgt.getZ(i) : 0;
  out[base + 19] = skinWgt !== undefined ? skinWgt.getW(i) : 0;
}

function buildOptionalSecondaryUvStream(
  geometry: BufferGeometry,
  count: number,
  baseByteOffset: number,
  preserveQuantized: boolean,
): { readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc } | undefined {
  const active: Array<{
    readonly attr: ReadableThreeAttr;
    readonly loc: number;
    readonly format: GPUVertexFormat;
    readonly byteSize: number;
  }> = [];
  for (let ch = 1; ch <= 7; ch++) {
    const attr = geometry.getAttribute(`uv${ch}`) as ReadableThreeAttr | undefined;
    if (attr === undefined || attr.count < count) continue;
    const qFmt = preserveQuantized ? resolveNativeQuantizedVertexFormat(attr) : undefined;
    const use16x2 = qFmt === 'float16x2' || qFmt === 'unorm16x2' || qFmt === 'snorm16x2';
    active.push({
      attr,
      loc: SECONDARY_UV_LOCATIONS[ch - 1] as number,
      format: use16x2 ? qFmt : 'float32x2',
      byteSize: use16x2 ? 4 : 8,
    });
  }
  if (active.length === 0) return undefined;
  let arrayStride = 0;
  const attributes = active.map((entry) => {
    const desc = { shaderLocation: entry.loc, offset: arrayStride, format: entry.format };
    arrayStride += entry.byteSize;
    return desc;
  });
  const bytes = new Uint8Array(count * arrayStride);
  const dv = new DataView(bytes.buffer);
  for (let v = 0; v < count; v++) {
    let cursor = v * arrayStride;
    for (let a = 0; a < active.length; a++) {
      const entry = active[a];
      if (entry === undefined) continue;
      if (entry.byteSize === 4) {
        dv.setUint16(cursor, readRawElement(entry.attr, v, 0) & 0xffff, true);
        dv.setUint16(
          cursor + 2,
          (entry.attr.itemSize >= 2 ? readRawElement(entry.attr, v, 1) : 0) & 0xffff,
          true,
        );
      } else {
        dv.setFloat32(cursor, entry.attr.getX(v), true);
        dv.setFloat32(cursor + 4, entry.attr.itemSize >= 2 ? entry.attr.getY(v) : 0, true);
      }
      cursor += entry.byteSize;
    }
  }
  return {
    bytes,
    stream: { offset: baseByteOffset, size: bytes.byteLength, arrayStride, attributes },
  };
}

function tryBuildQuantizedUvStream1(
  uvAttr: ReadableThreeAttr | undefined,
  count: number,
  offset: number,
): { readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc } | undefined {
  const fmt = resolveNativeQuantizedVertexFormat(uvAttr);
  if (uvAttr === undefined || (fmt !== 'float16x2' && fmt !== 'unorm16x2' && fmt !== 'snorm16x2')) {
    return undefined;
  }
  const bytes = packQuantized16x2Bytes(uvAttr, count);
  return {
    bytes,
    stream: {
      offset,
      size: bytes.byteLength,
      arrayStride: 4,
      attributes: [{ shaderLocation: STANDARD_VERTEX_LOCATIONS.uv0, offset: 0, format: fmt }],
    },
  };
}

function tryBuildQuantizedColorStream3(
  colorAttr: ReadableThreeAttr | undefined,
  count: number,
  offset: number,
): { readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc } | undefined {
  if (colorAttr === undefined || isSrgbAttr(colorAttr)) return undefined;
  const fmt = resolveNativeQuantizedVertexFormat(colorAttr);
  if (fmt === 'unorm8x4' || fmt === 'snorm8x4') {
    const defW = fmt === 'unorm8x4' ? 255 : 127;
    const bytes = packQuantized8x4Bytes(colorAttr, count, defW);
    return {
      bytes,
      stream: {
        offset,
        size: bytes.byteLength,
        arrayStride: 4,
        attributes: [{ shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: fmt }],
      },
    };
  }
  if (fmt === 'float16x4' || fmt === 'unorm16x4' || fmt === 'snorm16x4') {
    const defW = fmt === 'float16x4' ? 0x3c00 : fmt === 'unorm16x4' ? 65535 : 32767;
    const bytes = packQuantized16x4Bytes(colorAttr, count, defW);
    return {
      bytes,
      stream: {
        offset,
        size: bytes.byteLength,
        arrayStride: 8,
        attributes: [{ shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: fmt }],
      },
    };
  }
  return undefined;
}

function concatStreamChunks(
  chunks: readonly { readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc }[],
): { readonly data: Uint8Array; readonly streams: readonly KernelMeshVertexStreamDesc[] } {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i]?.bytes.byteLength ?? 0;
  const data = new Uint8Array(total);
  const streams: KernelMeshVertexStreamDesc[] = [];
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (c === undefined) continue;
    data.set(c.bytes, offset);
    streams.push({ ...c.stream, offset, size: c.bytes.byteLength });
    offset += c.bytes.byteLength;
  }
  return { data, streams };
}

/**
 * Packs a Three.js `BufferGeometry` into Wave E's canonical 5-Stream compressed vertex layout:
 * - Static: `24 B/vtx` (`VERTEX_LAYOUT_ID_STATIC_PACKED_24`: `pos 12B` + `uv0 8B` + `tangentFrame32 4B @location(14)`)
 *   or `40 B/vtx` (`VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40`: + `color 16B @location(13)` with full `COLOR_0.rgba`).
 * - Skinned: `36 B/vtx` (`VERTEX_LAYOUT_ID_SKINNED_PACKED_36`: `pos+u16x4+u8x4 24B` + `uv0 8B` + `tangentFrame32 4B`)
 *   plus optional Stream 3 `color` (`@location(13)`) and Stream 4 secondary `uv1..uv7` (`@location(6..12)`).
 * - When `options.preserveQuantizedStreams` is true, preserves native 4-byte-aligned `Float16` /
 *   `KHR_mesh_quantization` UV and linear color streams directly on GPU without Float32 expansion.
 */
function emptyCompressedFiveStreamResult(skinned: boolean): CompressedFiveStreamResult {
  const empty = new Uint8Array(skinned ? 36 : 24);
  return {
    data: empty,
    float32View: new Float32Array(empty.buffer),
    vertexStreams: [],
    vertexLayoutId: skinned
      ? VERTEX_LAYOUT_ID_SKINNED_PACKED_36
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24,
    vertexCount: 0,
    boundsMin: [0, 0, 0],
    boundsMax: [0, 0, 0],
  };
}

function applyOptionalQuantizedAndColorChunks(
  chunks: Array<{ readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc }>,
  skinned: boolean,
  preserveQuantized: boolean,
  uvAttr: ReadableThreeAttr | undefined,
  colorAttr: ReadableThreeAttr | undefined,
  colors: Float32Array | undefined,
  count: number,
): void {
  if (preserveQuantized) {
    const qUv = tryBuildQuantizedUvStream1(uvAttr, count, 0);
    if (qUv !== undefined && chunks[1] !== undefined) chunks[1] = qUv;
  }
  if (colors === undefined) return;
  if (skinned) {
    const qCol = preserveQuantized ? tryBuildQuantizedColorStream3(colorAttr, count, 0) : undefined;
    chunks.push(
      qCol ?? {
        bytes: new Uint8Array(colors.buffer, colors.byteOffset, colors.byteLength),
        stream: {
          offset: 0,
          size: colors.byteLength,
          arrayStride: 16,
          attributes: [
            { shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: 'float32x4' },
          ],
        },
      },
    );
  } else if (preserveQuantized && chunks[3] !== undefined) {
    const qCol = tryBuildQuantizedColorStream3(colorAttr, count, 0);
    if (qCol !== undefined) chunks[3] = qCol;
  }
}

export function packGeometryFiveStreamsCompressed(
  geometry: BufferGeometry,
  skinned: boolean,
  options?: CompressThreeGeometryOptions,
): CompressedFiveStreamResult {
  const uvChannel = options?.uvChannel ?? 0;
  const preserveQuantized = options?.preserveQuantizedStreams === true;
  const clean = buildCleanCanonicalInterleaved(geometry, skinned, uvChannel);
  if (clean.count <= 0) return emptyCompressedFiveStreamResult(skinned);
  const colorAttr = geometry.getAttribute('color') as ReadableThreeAttr | undefined;
  const uvAttr = geometry.getAttribute(uvChannel > 0 ? `uv${uvChannel}` : 'uv') as
    | ReadableThreeAttr
    | undefined;
  const colors = extractLinearRgbaColors(colorAttr, clean.count);
  const basePacked = skinned
    ? packFiveStreamSkinned36B(clean.interleaved, clean.count)
    : packFiveStreamStatic24B(clean.interleaved, clean.count, colors);
  const chunks = basePacked.streams.map((s) => ({
    bytes: basePacked.bytes.subarray(s.offset, s.offset + s.size),
    stream: s,
  }));
  applyOptionalQuantizedAndColorChunks(
    chunks,
    skinned,
    preserveQuantized,
    uvAttr,
    colorAttr,
    colors,
    clean.count,
  );
  const secUv = buildOptionalSecondaryUvStream(geometry, clean.count, 0, preserveQuantized);
  if (secUv !== undefined) chunks.push(secUv);
  const merged = concatStreamChunks(chunks);
  const vertexLayoutId = skinned
    ? VERTEX_LAYOUT_ID_SKINNED_PACKED_36
    : colors !== undefined
      ? VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24;
  return {
    data: merged.data,
    float32View: new Float32Array(
      merged.data.buffer,
      merged.data.byteOffset,
      merged.data.byteLength >>> 2,
    ),
    vertexStreams: merged.streams,
    vertexLayoutId,
    vertexCount: clean.count,
    boundsMin: clean.boundsMin,
    boundsMax: clean.boundsMax,
  };
}
