// Self-describing generic GPU asset, texture, equirectangular cubemap, geometry vertex-stream,
// and material pipeline-state packing primitives (zero Three.js dependency).

import { srgbChannelToLinear } from '@forgeax/engine-types';
import type {
  KernelDepthStencilDesc,
  KernelMeshVertexStreamDesc,
  KernelSamplerDesc,
} from './contract.js';
import {
  packGeneralGeometryVertices,
  tryPackDenseStaticVertices,
} from './dense-geometry-packing.js';

export {
  buildGenericGeometryVersionSignature,
  captureGeometryVersionSnapshot,
  doesGeometryVersionSnapshotMatch,
  doVertexOnlyGeometryAttrsMatch,
  extractAlignedIndexUpdateSlices,
  type GeometryVersionSnapshot,
} from './dense-geometry-packing.js';

import type {
  KernelPrimitiveTopology,
  KernelStandardMaterialInput,
  KernelStandardSubmeshInput,
  KernelStandardTextureInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  computeInterleavedBounds,
  type ExtendedTextureSlotName,
  float32ToHalf,
  halfToFloat32,
  type KernelShadingModel,
  STANDARD_VERTEX_LOCATIONS,
} from '@forgeax/engine-shader/kernel-frame';
import {
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from './dynamic-texture.js';

export type LooseProps<T> = {
  [K in keyof T]: Record<never, never> extends Pick<T, K> ? T[K] | undefined : T[K];
};

export function stripUndefinedProps<T extends object>(value: LooseProps<T>): T {
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) delete record[key];
  }
  return value as T;
}

export type FaceCullMode = 'back' | 'front' | 'none';
export type IndexedSubmeshGroup = KernelStandardSubmeshInput & { readonly materialIndex: number };

// Standard GL / WebGL / Three numeric enum values for self-describing asset descriptors.
const WRAP_REPEAT = 1000;
const WRAP_MIRRORED_REPEAT = 1002;
const FILTER_NEAREST = 1003;
const FILTER_NEAREST_MIPMAP_NEAREST = 1004;
const FILTER_NEAREST_MIPMAP_LINEAR = 1005;
const FILTER_LINEAR_MIPMAP_NEAREST = 1007;
const FILTER_LINEAR_MIPMAP_LINEAR = 1008;
const TYPE_HALF_FLOAT = 1016;
const TYPE_UNSIGNED_SHORT_4444 = 1017;
const TYPE_UNSIGNED_SHORT_5551 = 1018;
const FORMAT_RED = 1028;
const FORMAT_RG = 1030;
const SIDE_BACK = 1;
const SIDE_DOUBLE = 2;
const BLEND_NONE = 0;
const BLEND_NORMAL = 1;
const BLEND_ADDITIVE = 2;
const BLEND_SUBTRACTIVE = 3;
const BLEND_MULTIPLY = 4;
const BLEND_CUSTOM = 5;
const TANGENT_SPACE_NORMAL = 0;
const RGBA_DEPTH_PACKING = 3201;

const MIPMAP_MIN_FILTERS = new Set<number>([
  FILTER_NEAREST_MIPMAP_NEAREST,
  FILTER_NEAREST_MIPMAP_LINEAR,
  FILTER_LINEAR_MIPMAP_NEAREST,
  FILTER_LINEAR_MIPMAP_LINEAR,
]);

export function hasMipmapMinFilter(minFilter: number): boolean {
  return MIPMAP_MIN_FILTERS.has(minFilter);
}

export interface GenericVertexAttributeLike {
  readonly count: number;
  readonly itemSize: number;
  readonly normalized?: boolean;
  readonly array?: ArrayLike<number>;
  readonly version?: number;
  readonly isInterleavedBufferAttribute?: boolean;
  readonly data?: { readonly version: number };
  readonly colorSpace?: string;
  readonly space?: string;
  getX(index: number): number;
  getY(index: number): number;
  getZ(index: number): number;
  getW(index: number): number;
}

export interface CustomGeometryGroup {
  readonly active?: boolean;
  readonly start: number;
  readonly count: number;
  readonly materialIndex?: number;
}

export interface GenericGeometryLike {
  readonly name?: string;
  readonly drawRange: { readonly start: number; readonly count: number };
  readonly groups: readonly {
    readonly start: number;
    readonly count: number;
    readonly materialIndex?: number;
  }[];
  readonly morphTargetsRelative?: boolean;
  readonly morphAttributes: {
    readonly position?: readonly GenericVertexAttributeLike[];
    readonly normal?: readonly GenericVertexAttributeLike[];
    readonly color?: readonly GenericVertexAttributeLike[];
  };
  getAttribute(name: string): GenericVertexAttributeLike | undefined;
  getIndex(): GenericVertexAttributeLike | null;
}

export function readAttributeVersion(attr?: GenericVertexAttributeLike | null): number {
  if (!attr) return -1;
  if (attr.isInterleavedBufferAttribute && attr.data) return attr.data.version;
  return attr.version ?? 0;
}

function readAttrComponent(
  attr: GenericVertexAttributeLike | undefined,
  vertexIndex: number,
  component: number,
): number {
  if (!attr || component >= attr.itemSize) return 0;
  if (component === 0) return attr.getX(vertexIndex);
  if (component === 1) return attr.getY(vertexIndex);
  if (component === 2) return attr.getZ(vertexIndex);
  return attr.getW(vertexIndex);
}

function applyMorphTargetDeltas(
  out: Float32Array,
  vertexCount: number,
  stride: number,
  morphAttrs: readonly GenericVertexAttributeLike[],
  influences: readonly number[],
  relative: boolean,
): void {
  const base = relative ? out : out.slice();
  for (let m = 0; m < influences.length; m++) {
    const weight = influences[m];
    const target = morphAttrs[m];
    if (weight === undefined || Math.abs(weight) <= 1e-6 || !target) continue;
    const limit = Math.min(vertexCount, target.count);
    for (let i = 0; i < limit; i++) {
      const offset = i * stride;
      const dx = relative ? target.getX(i) : target.getX(i) - (base[offset] ?? 0);
      const dy = relative ? target.getY(i) : target.getY(i) - (base[offset + 1] ?? 0);
      const dz = relative ? target.getZ(i) : target.getZ(i) - (base[offset + 2] ?? 0);
      out[offset] = (out[offset] ?? 0) + dx * weight;
      out[offset + 1] = (out[offset + 1] ?? 0) + dy * weight;
      out[offset + 2] = (out[offset + 2] ?? 0) + dz * weight;
    }
  }
}

function hasActiveMorphs(
  morphAttrs?: readonly GenericVertexAttributeLike[],
  influences?: readonly number[],
): boolean {
  if (!morphAttrs || morphAttrs.length === 0 || !influences) return false;
  return influences.some((v) => Math.abs(v) > 1e-6);
}

export function extractAttributeChannel(
  attr: GenericVertexAttributeLike | undefined,
  vertexCount: number,
  width: number,
  morphAttrs?: readonly GenericVertexAttributeLike[],
  influences?: readonly number[],
  relative = false,
): Float32Array | undefined {
  if (!attr) return undefined;
  const activeMorph = hasActiveMorphs(morphAttrs, influences);
  if (
    !attr.normalized &&
    !activeMorph &&
    !attr.isInterleavedBufferAttribute &&
    attr.itemSize === width &&
    attr.array instanceof Float32Array &&
    attr.array.length >= vertexCount * width
  ) {
    return attr.array;
  }
  const out = new Float32Array(vertexCount * width);
  for (let i = 0; i < vertexCount; i++) {
    for (let c = 0; c < width; c++) {
      out[i * width + c] = c < attr.itemSize ? readAttrComponent(attr, i, c) : c === 3 ? 1 : 0;
    }
  }
  if (activeMorph && morphAttrs && influences) {
    applyMorphTargetDeltas(out, vertexCount, width, morphAttrs, influences, relative);
  }
  return out;
}

function applySingleMorphColorTarget(
  out: Float32Array,
  base: Float32Array,
  vertexCount: number,
  target: GenericVertexAttributeLike,
  weight: number,
  relative: boolean,
): void {
  const conv =
    target.colorSpace === 'srgb' || target.space === 'srgb'
      ? srgbChannelToLinear
      : (x: number) => x;
  const limit = Math.min(vertexCount, target.count);
  const itemSize = target.itemSize;
  for (let i = 0; i < limit; i++) {
    const off = i * 4;
    const tr = conv(target.getX(i));
    const tg = itemSize >= 2 ? conv(target.getY(i)) : tr;
    const tb = itemSize >= 3 ? conv(target.getZ(i)) : tr;
    out[off] = (out[off] ?? 0) + (relative ? tr : tr - (base[off] ?? 0)) * weight;
    out[off + 1] = (out[off + 1] ?? 0) + (relative ? tg : tg - (base[off + 1] ?? 0)) * weight;
    out[off + 2] = (out[off + 2] ?? 0) + (relative ? tb : tb - (base[off + 2] ?? 0)) * weight;
    if (itemSize >= 4) {
      const ta = target.getW(i);
      out[off + 3] = (out[off + 3] ?? 0) + (relative ? ta : ta - (base[off + 3] ?? 1)) * weight;
    }
  }
}

function applyMorphColorDeltas(
  out: Float32Array,
  vertexCount: number,
  morphAttrs: readonly GenericVertexAttributeLike[],
  influences: readonly number[],
  relative: boolean,
): void {
  const base = relative ? out : out.slice();
  for (let m = 0; m < influences.length; m++) {
    const weight = influences[m];
    const target = morphAttrs[m];
    if (weight !== undefined && Math.abs(weight) > 1e-6 && target) {
      applySingleMorphColorTarget(out, base, vertexCount, target, weight, relative);
    }
  }
}

export function extractLinearVertexColors(
  attr: GenericVertexAttributeLike | undefined,
  vertexCount: number,
  morphAttrs?: readonly GenericVertexAttributeLike[],
  influences?: readonly number[],
  relative = false,
): Float32Array | undefined {
  const activeMorph = hasActiveMorphs(morphAttrs, influences);
  if ((!attr && !activeMorph) || vertexCount <= 0) return undefined;
  const convert =
    attr?.colorSpace === 'srgb' || attr?.space === 'srgb' ? srgbChannelToLinear : (x: number) => x;
  const out = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const base = i * 4;
    if (attr) {
      const r = attr.getX(i);
      const g = attr.itemSize >= 2 ? attr.getY(i) : r;
      const b = attr.itemSize >= 3 ? attr.getZ(i) : r;
      const a = attr.itemSize >= 4 ? attr.getW(i) : 1;
      out[base] = convert(r);
      out[base + 1] = convert(g);
      out[base + 2] = convert(b);
      out[base + 3] = a;
    } else {
      out[base] = 1;
      out[base + 1] = 1;
      out[base + 2] = 1;
      out[base + 3] = 1;
    }
  }
  if (activeMorph && morphAttrs && influences) {
    applyMorphColorDeltas(out, vertexCount, morphAttrs, influences, relative);
  }
  return out;
}

const SPLIT_UV_SLOTS = [
  ['uv1', STANDARD_VERTEX_LOCATIONS.uv1],
  ['uv2', STANDARD_VERTEX_LOCATIONS.uv2],
  ['uv3', STANDARD_VERTEX_LOCATIONS.uv3],
  ['uv4', STANDARD_VERTEX_LOCATIONS.uv4],
  ['uv5', STANDARD_VERTEX_LOCATIONS.uv5],
  ['uv6', STANDARD_VERTEX_LOCATIONS.uv6],
  ['uv7', STANDARD_VERTEX_LOCATIONS.uv7],
] as const;

const BASE_STREAM_ATTRIBUTES: readonly KernelMeshVertexStreamDesc['attributes'][number][] = [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
  { shaderLocation: 1, offset: 12, format: 'float32x3' },
  { shaderLocation: 2, offset: 24, format: 'float32x2' },
  { shaderLocation: 3, offset: 32, format: 'float32x4' },
];

const SKINNED_STREAM_ATTRIBUTES: readonly KernelMeshVertexStreamDesc['attributes'][number][] = [
  ...BASE_STREAM_ATTRIBUTES,
  { shaderLocation: 4, offset: 48, format: 'float32x4' },
  { shaderLocation: 5, offset: 64, format: 'float32x4' },
];

function packSplitUvStreams(
  geometry: GenericGeometryLike,
  vertices: Float32Array,
  vertexCount: number,
  skinned: boolean,
  colors: Float32Array | undefined,
): {
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
} {
  const extraChunks: {
    bytes: Uint8Array;
    stride: number;
    attributes: readonly KernelMeshVertexStreamDesc['attributes'][number][];
  }[] = [];
  if (colors && colors.length >= vertexCount * 4) {
    extraChunks.push({
      bytes: new Uint8Array(colors.buffer, colors.byteOffset, vertexCount * 16),
      stride: 16,
      attributes: [
        { shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: 'float32x4' },
      ],
    });
  }
  const activeUvs: { readonly uv: Float32Array; readonly shaderLocation: number }[] = [];
  for (const [attrName, shaderLocation] of SPLIT_UV_SLOTS) {
    const uv = extractAttributeChannel(geometry.getAttribute(attrName), vertexCount, 2);
    if (uv) activeUvs.push({ uv, shaderLocation });
  }
  const firstUv = activeUvs[0];
  if (activeUvs.length === 1 && firstUv !== undefined) {
    extraChunks.push({
      bytes: new Uint8Array(firstUv.uv.buffer, firstUv.uv.byteOffset, vertexCount * 8),
      stride: 8,
      attributes: [{ shaderLocation: firstUv.shaderLocation, offset: 0, format: 'float32x2' }],
    });
  } else if (activeUvs.length > 1) {
    const uvCount = activeUvs.length;
    const interleaved = new Float32Array(vertexCount * uvCount * 2);
    for (let v = 0; v < vertexCount; v++) {
      const dstBase = v * uvCount * 2;
      const srcBase = v * 2;
      for (let u = 0; u < uvCount; u++) {
        const src = activeUvs[u]?.uv;
        if (src === undefined) continue;
        interleaved[dstBase + u * 2] = src[srcBase] ?? 0;
        interleaved[dstBase + u * 2 + 1] = src[srcBase + 1] ?? 0;
      }
    }
    extraChunks.push({
      bytes: new Uint8Array(interleaved.buffer),
      stride: uvCount * 8,
      attributes: activeUvs.map((entry, idx) => ({
        shaderLocation: entry.shaderLocation,
        offset: idx * 8,
        format: 'float32x2' as const,
      })),
    });
  }
  if (!extraChunks.length) return {};
  const baseBytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  let totalBytes = baseBytes.byteLength;
  for (const chunk of extraChunks) totalBytes += chunk.bytes.byteLength;
  const merged = new Uint8Array(totalBytes);
  merged.set(baseBytes, 0);
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: baseBytes.byteLength,
      arrayStride: skinned ? 80 : 48,
      attributes: skinned ? SKINNED_STREAM_ATTRIBUTES : BASE_STREAM_ATTRIBUTES,
    },
  ];
  let byteOffset = baseBytes.byteLength;
  for (const chunk of extraChunks) {
    merged.set(chunk.bytes, byteOffset);
    streams.push({
      offset: byteOffset,
      size: chunk.bytes.byteLength,
      arrayStride: chunk.stride,
      attributes: chunk.attributes,
    });
    byteOffset += chunk.bytes.byteLength;
  }
  return {
    splitVertexData: new Float32Array(merged.buffer, 0, merged.byteLength >>> 2),
    vertexStreams: streams,
  };
}

function buildWireframeLineIndices(
  geometry: GenericGeometryLike,
  vertexCount: number,
): Uint16Array | Uint32Array | undefined {
  const indexAttr = geometry.getIndex();
  const total = indexAttr ? indexAttr.count : vertexCount;
  const start = Math.max(0, Math.min(total, geometry.drawRange.start));
  const end = Number.isFinite(geometry.drawRange.count)
    ? Math.max(start, Math.min(total, start + Math.max(0, geometry.drawRange.count)))
    : total;
  const triCount = Math.floor((end - start) / 3);
  if (triCount <= 0) return undefined;
  const out = vertexCount > 65535 ? new Uint32Array(triCount * 6) : new Uint16Array(triCount * 6);
  for (let t = 0; t < triCount; t++) {
    const base = start + t * 3;
    const a = indexAttr ? indexAttr.getX(base) : base;
    const b = indexAttr ? indexAttr.getX(base + 1) : base + 1;
    const c = indexAttr ? indexAttr.getX(base + 2) : base + 2;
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

export function extractNormalizedIndices(
  geometry: GenericGeometryLike,
  vertexCount: number,
  lineLoop: boolean,
  wireframe = false,
): Uint16Array | Uint32Array | undefined {
  if (wireframe) return buildWireframeLineIndices(geometry, vertexCount);
  const indexAttr = geometry.getIndex();
  if (!indexAttr) {
    if (!lineLoop || vertexCount < 2) return undefined;
    const loopOut =
      vertexCount > 65535 ? new Uint32Array(vertexCount + 1) : new Uint16Array(vertexCount + 1);
    for (let i = 0; i <= vertexCount; i++) loopOut[i] = i % vertexCount;
    return loopOut;
  }
  const count = indexAttr.count;
  const raw = indexAttr.array;
  if (!lineLoop && (raw instanceof Uint16Array || raw instanceof Uint32Array)) {
    return raw.length === count ? raw : raw.subarray(0, count);
  }
  const useU32 = vertexCount > 65535 || raw instanceof Uint32Array;
  const length = lineLoop && count >= 2 ? count + 1 : count;
  const out = useU32 ? new Uint32Array(length) : new Uint16Array(length);
  for (let i = 0; i < count; i++) out[i] = indexAttr.getX(i);
  if (lineLoop && count >= 2) out[count] = out[0] ?? 0;
  return out;
}

export function createIndexedSubmesh(
  firstIndex: number,
  indexCount: number,
  firstVertex: number,
  vertexCount: number,
  materialIndex = 0,
): IndexedSubmeshGroup {
  return {
    firstIndex,
    indexCount,
    baseVertex: 0,
    firstVertex,
    vertexCount,
    materialIndex,
  };
}

export function extractSubmeshGroups(
  geometry: GenericGeometryLike,
  vertexCount: number,
  indexCount: number,
  customGroups?: readonly CustomGeometryGroup[],
): readonly IndexedSubmeshGroup[] {
  const total = indexCount > 0 ? indexCount : vertexCount;
  const rangeStart = Math.max(0, Math.min(total, geometry.drawRange.start));
  const rangeEnd = Number.isFinite(geometry.drawRange.count)
    ? Math.max(rangeStart, Math.min(total, rangeStart + Math.max(0, geometry.drawRange.count)))
    : total;
  const buildGroup = (start: number, count: number, materialIndex: number): IndexedSubmeshGroup =>
    indexCount > 0
      ? createIndexedSubmesh(start, count, 0, vertexCount, materialIndex)
      : createIndexedSubmesh(0, 0, start, count, materialIndex);
  const groups = customGroups
    ? customGroups.filter((group) => group.active !== false)
    : geometry.groups;
  if (!groups.length) return [buildGroup(rangeStart, rangeEnd - rangeStart, 0)];
  const result: IndexedSubmeshGroup[] = [buildGroup(rangeStart, rangeEnd - rangeStart, 0)];
  for (const group of groups) {
    const start = Math.max(rangeStart, group.start);
    const end = Number.isFinite(group.count)
      ? Math.min(rangeEnd, group.start + group.count)
      : rangeEnd;
    if (end > start) result.push(buildGroup(start, end - start, group.materialIndex ?? 0));
  }
  return result;
}

export type PackGeometryStreamsOptions = Partial<{
  skinned: boolean | undefined;
  topology: KernelPrimitiveTopology | undefined;
  uvChannel: number | undefined;
  supportsSplitStreams: boolean | undefined;
  morphInfluences: readonly number[] | undefined;
  lineLoop: boolean | undefined;
  wireframe: boolean | undefined;
  morphKey: string | undefined;
  customGroups: readonly CustomGeometryGroup[] | undefined;
}>;

export interface PackedGeometryStreams {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly submeshes: readonly IndexedSubmeshGroup[];
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
  readonly vertexCount: number;
  readonly splitVertexData?: Float32Array | undefined;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[] | undefined;
}

function hasResidentPositionStream(
  positionAttr: GenericVertexAttributeLike | undefined,
): positionAttr is GenericVertexAttributeLike {
  if (!positionAttr || positionAttr.count <= 0) return false;
  if (positionAttr.isInterleavedBufferAttribute) return true;
  const minLength = positionAttr.count * Math.max(1, positionAttr.itemSize);
  return positionAttr.array !== undefined && positionAttr.array.length >= minLength;
}

export function packGeometryStreams(
  geometry: GenericGeometryLike,
  options: PackGeometryStreamsOptions = {},
): PackedGeometryStreams | undefined {
  const positionAttr = geometry.getAttribute('position');
  if (!hasResidentPositionStream(positionAttr)) return undefined;
  const vertexCount = positionAttr.count;
  const skinned = options.skinned === true;
  const topology = options.topology ?? 'triangle-list';
  const isWireframe = options.wireframe === true;
  const base =
    tryPackDenseStaticVertices(geometry, positionAttr, vertexCount, options) ??
    packGeneralGeometryVertices(geometry, positionAttr, vertexCount, skinned, topology, options);
  const split =
    options.supportsSplitStreams && !isWireframe && topology === 'triangle-list'
      ? packSplitUvStreams(geometry, base.vertices, vertexCount, skinned, base.colors)
      : {};
  const indices = extractNormalizedIndices(
    geometry,
    vertexCount,
    options.lineLoop === true,
    isWireframe,
  );
  return {
    vertices: base.vertices,
    indices,
    submeshes: isWireframe
      ? [createIndexedSubmesh(0, indices?.length ?? 0, 0, vertexCount, 0)]
      : extractSubmeshGroups(geometry, vertexCount, indices?.length ?? 0, options.customGroups),
    boundsMin: base.boundsMin,
    boundsMax: base.boundsMax,
    vertexCount,
    ...split,
  };
}

export interface PointsBillboardOptions {
  readonly worldMatrix: ArrayLike<number>;
  readonly cameraWorld?: ArrayLike<number> | undefined;
  readonly cameraProj?: ArrayLike<number> | undefined;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pixelRatio: number;
  readonly pointSize: number;
  readonly sizeAttenuation: boolean;
  readonly isOrthographic: boolean;
}

const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;
const BILLBOARD_CORNERS = [
  [-1, -1, 0, 0],
  [1, -1, 1, 0],
  [1, 1, 1, 1],
  [-1, 1, 0, 1],
] as const;

function normalizeMatrixAxis(m: ArrayLike<number>, offset: number): [number, number, number] {
  const x = Number(m[offset] ?? 0);
  const y = Number(m[offset + 1] ?? 0);
  const z = Number(m[offset + 2] ?? 0);
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function transformPointByMat4(
  m: ArrayLike<number>,
  px: number,
  py: number,
  pz: number,
): [number, number, number] {
  const m0 = Number(m[0] ?? 1);
  const m1 = Number(m[1] ?? 0);
  const m2 = Number(m[2] ?? 0);
  const m3 = Number(m[3] ?? 0);
  const m4 = Number(m[4] ?? 0);
  const m5 = Number(m[5] ?? 1);
  const m6 = Number(m[6] ?? 0);
  const m7 = Number(m[7] ?? 0);
  const m8 = Number(m[8] ?? 0);
  const m9 = Number(m[9] ?? 0);
  const m10 = Number(m[10] ?? 1);
  const m11 = Number(m[11] ?? 0);
  const m12 = Number(m[12] ?? 0);
  const m13 = Number(m[13] ?? 0);
  const m14 = Number(m[14] ?? 0);
  const m15 = Number(m[15] ?? 1);
  const w = 1 / (m3 * px + m7 * py + m11 * pz + m15 || 1);
  return [
    (m0 * px + m4 * py + m8 * pz + m12) * w,
    (m1 * px + m5 * py + m9 * pz + m13) * w,
    (m2 * px + m6 * py + m10 * pz + m14) * w,
  ];
}

function writeBillboardQuadVertices(
  vertices: Float32Array,
  quadIndex: number,
  sourceIndex: number,
  worldPos: readonly [number, number, number],
  halfW: number,
  halfH: number,
  rightAxis: readonly [number, number, number],
  upAxis: readonly [number, number, number],
  forwardAxis: readonly [number, number, number],
  colors: Float32Array | undefined,
  hasAlpha: boolean,
): void {
  for (let c = 0; c < 4; c++) {
    const corner = BILLBOARD_CORNERS[c] ?? BILLBOARD_CORNERS[0];
    const base = (quadIndex * 4 + c) * 12;
    vertices[base] = worldPos[0] + rightAxis[0] * corner[0] * halfW + upAxis[0] * corner[1] * halfH;
    vertices[base + 1] =
      worldPos[1] + rightAxis[1] * corner[0] * halfW + upAxis[1] * corner[1] * halfH;
    vertices[base + 2] =
      worldPos[2] + rightAxis[2] * corner[0] * halfW + upAxis[2] * corner[1] * halfH;
    vertices[base + 3] = forwardAxis[0];
    vertices[base + 4] = forwardAxis[1];
    vertices[base + 5] = forwardAxis[2];
    vertices[base + 6] = corner[2];
    vertices[base + 7] = corner[3];
    if (colors) {
      vertices[base + 8] = colors[sourceIndex * 4] ?? 1;
      vertices[base + 9] = colors[sourceIndex * 4 + 1] ?? 1;
      vertices[base + 10] = colors[sourceIndex * 4 + 2] ?? 1;
      vertices[base + 11] = hasAlpha
        ? 3 + Math.max(0, Math.min(1, colors[sourceIndex * 4 + 3] ?? 1))
        : 2;
    } else {
      vertices[base + 8] = rightAxis[0];
      vertices[base + 9] = rightAxis[1];
      vertices[base + 10] = rightAxis[2];
      vertices[base + 11] = 1;
    }
  }
}

function computeBillboardHalfExtents(
  viewZ: number,
  projX: number,
  projY: number,
  pixelSize: number,
  perspHalf: number,
  options: PointsBillboardOptions,
): readonly [number, number] {
  if (options.isOrthographic) return [pixelSize / projX, pixelSize / projY];
  if (options.sizeAttenuation) {
    return [Math.max(perspHalf, viewZ / projX), Math.max(perspHalf, viewZ / projY)];
  }
  return [(pixelSize / projX) * viewZ, (pixelSize / projY) * viewZ];
}

export function packPointsBillboardQuads(
  geometry: GenericGeometryLike,
  options: PointsBillboardOptions,
):
  | {
      readonly vertices: Float32Array;
      readonly indices: Uint16Array | Uint32Array;
      readonly boundsMin: [number, number, number];
      readonly boundsMax: [number, number, number];
    }
  | undefined {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr || posAttr.count <= 0) return undefined;
  const start = Math.max(0, Math.min(posAttr.count, geometry.drawRange.start));
  const end = Number.isFinite(geometry.drawRange.count)
    ? Math.min(posAttr.count, start + Math.max(0, geometry.drawRange.count))
    : posAttr.count;
  const pointCount = Math.max(0, end - start);
  if (pointCount === 0) return undefined;
  const colorAttr = geometry.getAttribute('color');
  const colors = extractLinearVertexColors(colorAttr, posAttr.count);
  const hasAlpha = (colorAttr?.itemSize ?? 0) >= 4;
  const camWorld = options.cameraWorld ?? IDENTITY_MAT4;
  const rightAxis = normalizeMatrixAxis(camWorld, 0);
  const upAxis = normalizeMatrixAxis(camWorld, 4);
  const forwardAxis = normalizeMatrixAxis(camWorld, 8);
  const projYRaw = Math.max(1e-5, Math.abs(Number(options.cameraProj?.[5] ?? 1)));
  const projX =
    Math.max(1e-5, Math.abs(Number(options.cameraProj?.[0] ?? 1))) *
    Math.max(1, options.viewportWidth);
  const projY = projYRaw * Math.max(1, options.viewportHeight);
  const pixelSize = Math.max(options.pointSize * Math.max(0.01, options.pixelRatio), 1);
  const perspHalf = (options.pointSize / projYRaw) * 0.5;
  const vertices = new Float32Array(pointCount * 48);
  const camX = Number(camWorld[12] ?? 0);
  const camY = Number(camWorld[13] ?? 0);
  const camZ = Number(camWorld[14] ?? 0);
  for (let p = 0; p < pointCount; p++) {
    const srcIdx = start + p;
    const wp = transformPointByMat4(
      options.worldMatrix,
      readAttrComponent(posAttr, srcIdx, 0),
      readAttrComponent(posAttr, srcIdx, 1),
      readAttrComponent(posAttr, srcIdx, 2),
    );
    const viewZ = Math.max(
      1e-5,
      (camX - wp[0]) * forwardAxis[0] +
        (camY - wp[1]) * forwardAxis[1] +
        (camZ - wp[2]) * forwardAxis[2],
    );
    const [halfW, halfH] = computeBillboardHalfExtents(
      viewZ,
      projX,
      projY,
      pixelSize,
      perspHalf,
      options,
    );
    writeBillboardQuadVertices(
      vertices,
      p,
      srcIdx,
      wp,
      halfW,
      halfH,
      rightAxis,
      upAxis,
      forwardAxis,
      colors,
      hasAlpha,
    );
  }
  const bounds = computeInterleavedBounds(vertices, 12);
  const indices =
    pointCount * 4 > 65535 ? new Uint32Array(pointCount * 6) : new Uint16Array(pointCount * 6);
  for (let p = 0; p < pointCount; p++) {
    const v0 = p * 4;
    const i0 = p * 6;
    indices[i0] = v0;
    indices[i0 + 1] = v0 + 1;
    indices[i0 + 2] = v0 + 2;
    indices[i0 + 3] = v0;
    indices[i0 + 4] = v0 + 2;
    indices[i0 + 5] = v0 + 3;
  }
  return {
    vertices,
    indices,
    boundsMin: [bounds.min[0], bounds.min[1], bounds.min[2]],
    boundsMax: [bounds.max[0], bounds.max[1], bounds.max[2]],
  };
}

const COMPRESSED_FORMAT_TABLE: readonly [number, GPUTextureFormat, boolean][] = [
  [36492, 'bc7-rgba-unorm', true],
  [33776, 'bc1-rgba-unorm', true],
  [33777, 'bc1-rgba-unorm', true],
  [33778, 'bc2-rgba-unorm', true],
  [33779, 'bc3-rgba-unorm', true],
  [36283, 'bc4-r-unorm', false],
  [36285, 'bc5-rg-unorm', false],
  [36495, 'bc6h-rgb-ufloat', false],
  [37808, 'astc-4x4-unorm', true],
  [37809, 'astc-5x4-unorm', true],
  [37810, 'astc-5x5-unorm', true],
  [37811, 'astc-6x5-unorm', true],
  [37812, 'astc-6x6-unorm', true],
  [37813, 'astc-8x5-unorm', true],
  [37814, 'astc-8x6-unorm', true],
  [37815, 'astc-8x8-unorm', true],
  [37816, 'astc-10x5-unorm', true],
  [37817, 'astc-10x6-unorm', true],
  [37818, 'astc-10x8-unorm', true],
  [37819, 'astc-10x10-unorm', true],
  [37820, 'astc-12x10-unorm', true],
  [37821, 'astc-12x12-unorm', true],
  [37492, 'etc2-rgb8unorm', true],
  [37493, 'etc2-rgb8unorm-srgb', false],
  [37496, 'etc2-rgba8unorm', true],
  [37497, 'etc2-rgba8unorm-srgb', false],
];

const COMPRESSED_FORMAT_MAP = new Map<number, readonly [GPUTextureFormat, GPUTextureFormat]>(
  COMPRESSED_FORMAT_TABLE.map(([code, linearFmt, hasSrgbVariant]) => [
    code,
    [linearFmt, (hasSrgbVariant ? `${linearFmt}-srgb` : linearFmt) as GPUTextureFormat],
  ]),
);

export function flipImageRows(
  source: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number,
): Uint8Array {
  const rowBytes = width * bytesPerPixel;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const srcStart = (height - 1 - y) * rowBytes;
    out.set(source.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return out;
}

export function concatByteSlices(slices: readonly Uint8Array[]): Uint8Array | undefined {
  if (!slices[0]) return undefined;
  if (slices.length === 1) return slices[0];
  let totalLength = 0;
  for (const slice of slices) totalLength += slice.byteLength;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const slice of slices) {
    out.set(slice, offset);
    offset += slice.byteLength;
  }
  return out;
}

export interface GenericUvMatrixTextureLike {
  readonly matrixAutoUpdate?: boolean;
  readonly matrix?: { readonly elements: ArrayLike<number> };
  updateMatrix?(): void;
}

export function packUvTransformMatrix(
  texture?: GenericUvMatrixTextureLike | null,
): readonly [number, number, number, number, number, number] {
  if (texture?.matrixAutoUpdate) texture.updateMatrix?.();
  const elements = texture?.matrix?.elements;
  if (!elements) return [1, 0, 0, 1, 0, 0];
  return [
    Number(elements[0] ?? 1),
    Number(elements[1] ?? 0),
    Number(elements[3] ?? 0),
    Number(elements[4] ?? 1),
    Number(elements[6] ?? 0),
    Number(elements[7] ?? 0),
  ];
}

export function decomposeUvTransformMatrix(
  elements: readonly [number, number, number, number, number, number],
): {
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
} {
  if (Math.abs(elements[1]) < 1e-7 && Math.abs(elements[2]) < 1e-7) {
    return {
      offset: [elements[4], elements[5]],
      scale: [elements[0], elements[3]],
      rotation: 0,
    };
  }
  const scaleX = Math.hypot(elements[0], elements[1]) || 1;
  const rotation = Math.atan2(elements[1], elements[0]);
  const cosR = Math.cos(rotation);
  const sinR = Math.sin(rotation);
  const scaleY = Math.abs(cosR) >= Math.abs(sinR) ? elements[3] / cosR : -elements[2] / sinR;
  return {
    offset: [elements[4], elements[5]],
    scale: [scaleX, scaleY],
    rotation,
  };
}

export interface GenericTexturePayloadLike {
  readonly name?: string;
  readonly image?: unknown;
  readonly mipmaps?: readonly {
    readonly data?: ArrayBufferView;
    readonly width?: number;
    readonly height?: number;
  }[];
  readonly format?: number;
  readonly type?: number;
  readonly colorSpace?: string;
  readonly flipY: boolean;
  readonly generateMipmaps?: boolean;
  readonly wrapS?: number;
  readonly wrapT?: number;
  readonly minFilter?: number;
  readonly magFilter?: number;
  readonly anisotropy?: number;
  readonly isCompressedTexture?: boolean;
  readonly isCompressedArrayTexture?: boolean;
  readonly isDataArrayTexture?: boolean;
  readonly isCubeTexture?: boolean;
}

function collectClampedMipSlices(
  mipmaps: readonly {
    readonly data?: ArrayBufferView;
    readonly width?: number;
    readonly height?: number;
  }[],
  maxDimension: number,
): { readonly startMip: number; readonly slices: Uint8Array[] } | undefined {
  let startMip = 0;
  while (
    startMip + 1 < mipmaps.length &&
    ((mipmaps[startMip]?.width ?? 0) > maxDimension ||
      (mipmaps[startMip]?.height ?? 0) > maxDimension)
  ) {
    startMip++;
  }
  const slices: Uint8Array[] = [];
  for (let i = startMip; i < mipmaps.length; i++) {
    const mipData = mipmaps[i]?.data;
    if (!mipData || mipData.byteLength === 0) return undefined;
    slices.push(new Uint8Array(mipData.buffer, mipData.byteOffset, mipData.byteLength));
  }
  return { startMip, slices };
}

export function extractCompressedTextureInput(
  texture: GenericTexturePayloadLike,
  key: string,
  maxDimension: number,
): KernelStandardTextureInput | undefined {
  const isCompressed =
    texture.isCompressedTexture === true || texture.isCompressedArrayTexture === true;
  const formatPair = isCompressed ? COMPRESSED_FORMAT_MAP.get(Number(texture.format)) : undefined;
  const mipmaps = texture.mipmaps;
  if (!formatPair || !Array.isArray(mipmaps) || mipmaps.length === 0) return undefined;
  const collected = collectClampedMipSlices(mipmaps, maxDimension);
  if (!collected) return undefined;
  const img = texture.image as
    | { width?: number; height?: number; depth?: number }
    | null
    | undefined;
  const width = Math.floor(mipmaps[collected.startMip]?.width ?? img?.width ?? 0);
  const height = Math.floor(mipmaps[collected.startMip]?.height ?? img?.height ?? 0);
  const data = width >= 1 && height >= 1 ? concatByteSlices(collected.slices) : undefined;
  if (!data) return undefined;
  const depth = Math.floor(img?.depth ?? 0);
  return stripUndefinedProps<KernelStandardTextureInput>({
    key,
    width,
    height,
    data,
    format: texture.colorSpace === 'srgb' ? formatPair[1] : formatPair[0],
    mipLevelCount: collected.slices.length,
    arrayLayerCount:
      texture.isCompressedArrayTexture === true || depth > 1 ? Math.max(1, depth) : undefined,
    label: texture.name || key,
  });
}

export function encodeMipLevelBytes(
  raw: ArrayBufferView,
  width: number,
  height: number,
  channels: number,
  flipY: boolean,
): Uint8Array | undefined {
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    const bytes = new Uint8Array(
      raw.buffer,
      raw.byteOffset,
      Math.min(raw.byteLength, width * height * channels),
    );
    return flipY ? flipImageRows(bytes, width, height, channels) : bytes;
  }
  if (raw instanceof Uint16Array) {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return flipY ? flipImageRows(bytes, width, height, channels * 2) : bytes;
  }
  if (!(raw instanceof Float32Array)) return undefined;
  const half = new Uint16Array(width * height * channels);
  const count = Math.min(half.length, raw.length);
  for (let i = 0; i < count; i++) half[i] = float32ToHalf(raw[i] ?? 0);
  const bytes = new Uint8Array(half.buffer);
  return flipY ? flipImageRows(bytes, width, height, channels * 2) : bytes;
}

export function unpackPacked16BitRgba(
  raw: Uint16Array,
  width: number,
  height: number,
  pixelType: number,
  flipY: boolean,
): Uint8Array | undefined {
  const is4444 = pixelType === TYPE_UNSIGNED_SHORT_4444;
  if (raw.length < width * height || (!is4444 && pixelType !== TYPE_UNSIGNED_SHORT_5551)) {
    return undefined;
  }
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = (flipY ? height - 1 - y : y) * width;
    const dstRow = y * width;
    for (let x = 0; x < width; x++) {
      const packed = raw[srcRow + x] ?? 0;
      const dst = (dstRow + x) * 4;
      if (is4444) {
        out[dst] = ((packed >>> 12) & 15) * 17;
        out[dst + 1] = ((packed >>> 8) & 15) * 17;
        out[dst + 2] = ((packed >>> 4) & 15) * 17;
        out[dst + 3] = (packed & 15) * 17;
      } else {
        out[dst] = (((packed >>> 11) & 31) * 527 + 23) >> 6;
        out[dst + 1] = (((packed >>> 6) & 31) * 527 + 23) >> 6;
        out[dst + 2] = (((packed >>> 1) & 31) * 527 + 23) >> 6;
        out[dst + 3] = packed & 1 ? 255 : 0;
      }
    }
  }
  return out;
}

const DOM_IMAGE_CTOR_NAMES = [
  'HTMLCanvasElement',
  'OffscreenCanvas',
  'ImageBitmap',
  'HTMLImageElement',
  'HTMLVideoElement',
] as const;

export function isDomImageSource(image: unknown): boolean {
  if (!image || typeof image !== 'object') return false;
  const globals = globalThis as Record<string, unknown>;
  for (const ctorName of DOM_IMAGE_CTOR_NAMES) {
    const ctor = globals[ctorName];
    if (typeof ctor === 'function' && image instanceof (ctor as new () => object)) return true;
  }
  return false;
}

function drawDomSourceToRgba(
  image: unknown,
  width: number,
  height: number,
  flipY: boolean,
): Uint8Array | undefined {
  if (!isDomImageSource(image) || typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    if (flipY) ctx.setTransform(1, 0, 0, -1, 0, height);
    ctx.drawImage(image as CanvasImageSource, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    return new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function readDomImageRgba(
  image: unknown,
  flipY: boolean,
): { readonly width: number; readonly height: number; readonly bytes: Uint8Array } | undefined {
  if (!image || typeof image !== 'object') return undefined;
  const src = image as Partial<{
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
    videoWidth: number;
    videoHeight: number;
    data: unknown;
    getContext: (kind: string, opts?: unknown) => CanvasRenderingContext2D | null;
  }>;
  const width = Math.floor(src.naturalWidth ?? src.videoWidth ?? src.width ?? 0);
  const height = Math.floor(src.naturalHeight ?? src.videoHeight ?? src.height ?? 0);
  if (width < 1 || height < 1) return undefined;
  const raw =
    src.data instanceof Uint8Array || src.data instanceof Uint8ClampedArray
      ? src.data
      : typeof src.getContext === 'function'
        ? src.getContext('2d', { willReadFrequently: true })?.getImageData(0, 0, width, height).data
        : undefined;
  if (raw) {
    const view = new Uint8Array(
      raw.buffer,
      raw.byteOffset,
      Math.min(raw.byteLength, width * height * 4),
    );
    return { width, height, bytes: flipY ? flipImageRows(view, width, height, 4) : view };
  }
  const bytes = drawDomSourceToRgba(image, width, height, flipY);
  return bytes ? { width, height, bytes } : undefined;
}

function resolveTypedTextureFormat(
  channels: number,
  isUint8: boolean,
  srgb: boolean,
): TextureFormatCode {
  if (isUint8) {
    if (channels === 1) return TEXTURE_FORMAT_R8_UNORM;
    if (channels === 2) return TEXTURE_FORMAT_RG8_UNORM;
    return srgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM;
  }
  if (channels === 1) return TEXTURE_FORMAT_R16_FLOAT;
  if (channels === 2) return TEXTURE_FORMAT_RG16_FLOAT;
  return TEXTURE_FORMAT_RGBA16_FLOAT;
}

function packArrayTextureLayers(
  raw: ArrayBufferView,
  width: number,
  height: number,
  channels: number,
  layers: number,
  flipY: boolean,
): { readonly data: Uint8Array } | undefined {
  const elementsPerLayer = width * height * channels;
  const bytesPerElement = raw instanceof Float32Array ? 4 : raw instanceof Uint16Array ? 2 : 1;
  if (raw.byteLength < elementsPerLayer * layers * bytesPerElement) return undefined;
  const slices: Uint8Array[] = [];
  const encodedLayerBytes = elementsPerLayer * (bytesPerElement > 1 ? 2 : 1);
  for (let layer = 0; layer < layers; layer++) {
    const byteOffset = raw.byteOffset + layer * elementsPerLayer * bytesPerElement;
    const layerView =
      bytesPerElement === 4
        ? new Float32Array(raw.buffer, byteOffset, elementsPerLayer)
        : bytesPerElement === 2
          ? new Uint16Array(raw.buffer, byteOffset, elementsPerLayer)
          : new Uint8Array(raw.buffer, byteOffset, elementsPerLayer);
    const encoded = encodeMipLevelBytes(layerView, width, height, channels, flipY);
    if (!encoded) return undefined;
    slices.push(encoded.subarray(0, encodedLayerBytes));
  }
  const data = concatByteSlices(slices);
  return data ? { data } : undefined;
}

function packExplicitTextureMipChain(
  mipmaps: readonly { width?: number; height?: number; data?: ArrayBufferView }[] | undefined,
  width: number,
  height: number,
  channels: number,
  flipY: boolean,
): { readonly data: Uint8Array; readonly mips: number } | undefined {
  if (!Array.isArray(mipmaps) || mipmaps.length <= 1) return undefined;
  const slices: Uint8Array[] = [];
  for (let level = 0; level < mipmaps.length; level++) {
    const mip = mipmaps[level];
    const mipW = Math.max(1, width >> level);
    const mipH = Math.max(1, height >> level);
    if (!mip?.data || Math.floor(mip.width ?? 0) !== mipW || Math.floor(mip.height ?? 0) !== mipH) {
      break;
    }
    const encoded = encodeMipLevelBytes(mip.data, mipW, mipH, channels, flipY);
    if (!encoded) break;
    slices.push(encoded);
  }
  const data = slices.length > 1 ? concatByteSlices(slices) : undefined;
  return data ? { data, mips: slices.length } : undefined;
}

function extractTypedTextureInput(
  texture: GenericTexturePayloadLike,
  key: string,
  width: number,
  height: number,
  raw: ArrayBufferView,
  layers: number,
): KernelStandardTextureInput | undefined {
  const wantMips = texture.generateMipmaps !== false && (width > 1 || height > 1);
  const buildInput = (
    data: Uint8Array,
    format: TextureFormatCode,
    generateMips: boolean,
    mipLevelCount?: number,
  ): KernelStandardTextureInput =>
    stripUndefinedProps<KernelStandardTextureInput>({
      key,
      width,
      height,
      data,
      format,
      arrayLayerCount: layers,
      mipLevelCount,
      generateMips,
      label: texture.name || key,
    });
  if (layers === 1 && raw instanceof Uint16Array) {
    const unpacked = unpackPacked16BitRgba(raw, width, height, Number(texture.type), texture.flipY);
    if (unpacked) return buildInput(unpacked, TEXTURE_FORMAT_RGBA8_UNORM, wantMips);
  }
  const isUint8 = raw instanceof Uint8Array || raw instanceof Uint8ClampedArray;
  if (!isUint8 && !(raw instanceof Uint16Array) && !(raw instanceof Float32Array)) return undefined;
  const channels = texture.format === FORMAT_RED ? 1 : texture.format === FORMAT_RG ? 2 : 4;
  const format = resolveTypedTextureFormat(channels, isUint8, texture.colorSpace === 'srgb');
  const genMips =
    raw instanceof Float32Array ? wantMips && texture.type !== TYPE_HALF_FLOAT : wantMips;
  if (layers > 1) {
    const layered = packArrayTextureLayers(raw, width, height, channels, layers, texture.flipY);
    return layered ? buildInput(layered.data, format, genMips) : undefined;
  }
  const mipped = packExplicitTextureMipChain(
    texture.mipmaps,
    width,
    height,
    channels,
    texture.flipY,
  );
  if (mipped) return buildInput(mipped.data, format, false, mipped.mips);
  const data = encodeMipLevelBytes(raw, width, height, channels, texture.flipY);
  return data ? buildInput(data, format, genMips) : undefined;
}

function extractCubeDomTextureInput(
  texture: GenericTexturePayloadLike,
  key: string,
  format: TextureFormatCode,
): KernelStandardTextureInput | undefined {
  const images = texture.image;
  if (!Array.isArray(images) || images.length !== 6) return undefined;
  const faces: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  for (let face = 0; face < 6; face++) {
    const decoded = readDomImageRgba(images[face], false);
    if (!decoded || (face > 0 && (decoded.width !== width || decoded.height !== height))) {
      return undefined;
    }
    width = decoded.width;
    height = decoded.height;
    faces.push(decoded.bytes);
  }
  const data = concatByteSlices(faces);
  return data
    ? {
        key,
        width,
        height,
        data,
        format,
        arrayLayerCount: 6,
        generateMips: width > 1 && height > 1,
        label: texture.name || key,
      }
    : undefined;
}

export function extractStandardTextureInput(
  texture: GenericTexturePayloadLike,
  key: string,
): KernelStandardTextureInput | undefined {
  const format: TextureFormatCode =
    texture.colorSpace === 'srgb' ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM;
  if (texture.isCubeTexture === true) return extractCubeDomTextureInput(texture, key, format);
  const img = texture.image as
    | { width?: number; height?: number; depth?: number; data?: ArrayBufferView }
    | null
    | undefined;
  if (!img) return undefined;
  if (img.data) {
    const width = Math.floor(img.width ?? 0);
    const height = Math.floor(img.height ?? 0);
    const layers =
      texture.isDataArrayTexture === true && (img.depth ?? 0) > 1 ? Math.floor(img.depth ?? 1) : 1;
    return width >= 1 && height >= 1
      ? extractTypedTextureInput(texture, key, width, height, img.data, layers)
      : undefined;
  }
  const dom = readDomImageRgba(img, texture.flipY);
  return dom
    ? {
        key,
        width: dom.width,
        height: dom.height,
        data: dom.bytes,
        format,
        arrayLayerCount: 1,
        generateMips: texture.generateMipmaps !== false && (dom.width > 1 || dom.height > 1),
        label: texture.name || key,
      }
    : undefined;
}

function mapWrapAddressMode(wrap: number): 'repeat' | 'mirror-repeat' | 'clamp-to-edge' {
  if (wrap === WRAP_REPEAT) return 'repeat';
  if (wrap === WRAP_MIRRORED_REPEAT) return 'mirror-repeat';
  return 'clamp-to-edge';
}

function isNearestTexFilter(filter: number): boolean {
  return (
    filter === FILTER_NEAREST ||
    filter === FILTER_NEAREST_MIPMAP_NEAREST ||
    filter === FILTER_NEAREST_MIPMAP_LINEAR
  );
}

export function resolveTextureSamplerSpec(texture: {
  readonly wrapS?: number;
  readonly wrapT?: number;
  readonly minFilter?: number;
  readonly magFilter?: number;
  readonly anisotropy?: number;
}): { readonly key: string; readonly desc: KernelSamplerDesc } {
  const addressU = mapWrapAddressMode(Number(texture.wrapS));
  const addressV = mapWrapAddressMode(Number(texture.wrapT));
  const minFilterCode = Number(texture.minFilter);
  const magFilter = isNearestTexFilter(Number(texture.magFilter)) ? 'nearest' : 'linear';
  const minFilter = isNearestTexFilter(minFilterCode) ? 'nearest' : 'linear';
  const mipmapFilter =
    minFilterCode === FILTER_NEAREST ||
    minFilterCode === FILTER_NEAREST_MIPMAP_NEAREST ||
    minFilterCode === FILTER_LINEAR_MIPMAP_NEAREST
      ? 'nearest'
      : 'linear';
  const anisotropy =
    magFilter === 'linear' && minFilter === 'linear' && mipmapFilter === 'linear'
      ? Math.max(1, Math.min(16, Math.floor(Number(texture.anisotropy) || 1)))
      : 1;
  const key = `three-smp:${addressU}:${addressV}:${magFilter}:${minFilter}:${mipmapFilter}${anisotropy > 1 ? `:a${anisotropy}` : ''}`;
  return {
    key,
    desc: stripUndefinedProps<KernelSamplerDesc>({
      addressModeU: addressU,
      addressModeV: addressV,
      addressModeW: 'clamp-to-edge',
      magFilter,
      minFilter,
      mipmapFilter,
      maxAnisotropy: anisotropy > 1 ? anisotropy : undefined,
      label: key,
    }),
  };
}

const CUBEMAP_FACE_BASES = [
  [1, 0, 0, 0, -1, 0, 0, 0, -1],
  [-1, 0, 0, 0, -1, 0, 0, 0, 1],
  [0, 1, 0, 1, 0, 0, 0, 0, 1],
  [0, -1, 0, 1, 0, 0, 0, 0, -1],
  [0, 0, 1, 1, 0, 0, 0, -1, 0],
  [0, 0, -1, -1, 0, 0, 0, -1, 0],
] as const;

interface EquirectSamplingContext {
  readonly raw: Uint8Array | Uint16Array | Float32Array;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly mode: 0 | 1 | 2;
  readonly srgb: boolean;
  readonly flipY: boolean;
}

function readEquirectChannel(ctx: EquirectSamplingContext, index: number): number {
  const value = ctx.raw[index] ?? 0;
  if (ctx.mode === 0) return ctx.srgb ? srgbChannelToLinear(value / 255) : value / 255;
  return ctx.mode === 1 ? halfToFloat32(value) : value;
}

function readEquirectPixelRgb(
  ctx: EquirectSamplingContext,
  baseIndex: number,
): readonly [number, number, number] {
  const r = readEquirectChannel(ctx, baseIndex);
  const g = ctx.channels >= 2 ? readEquirectChannel(ctx, baseIndex + 1) : r;
  const b = ctx.channels >= 3 ? readEquirectChannel(ctx, baseIndex + 2) : r;
  return [r, g, b];
}

function sampleEquirectDirection(
  ctx: EquirectSamplingContext,
  face: number,
  u: number,
  v: number,
  outRgb: Float32Array,
  dstOffset: number,
): void {
  const basis = CUBEMAP_FACE_BASES[face] ?? CUBEMAP_FACE_BASES[0];
  const dx = basis[0] + basis[3] * u + basis[6] * v;
  const dy = basis[1] + basis[4] * u + basis[7] * v;
  const dz = basis[2] + basis[5] * u + basis[8] * v;
  const invLen = 1 / (Math.hypot(dx, dy, dz) || 1);
  const fx = (Math.atan2(dz * invLen, dx * invLen) / (Math.PI * 2) + 0.5) * ctx.width - 0.5;
  const rawV = Math.asin(Math.max(-1, Math.min(1, dy * invLen))) / Math.PI + 0.5;
  const fy = (ctx.flipY ? 1 - rawV : rawV) * ctx.height - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy < 0 || fy > ctx.height - 1 ? 0 : fy - iy;
  const x0 = ((ix % ctx.width) + ctx.width) % ctx.width;
  const y0 = Math.max(0, Math.min(ctx.height - 1, iy));
  const x1 = (x0 + 1) % ctx.width;
  const y1 = Math.min(ctx.height - 1, y0 + 1);
  const p00 = readEquirectPixelRgb(ctx, (y0 * ctx.width + x0) * ctx.channels);
  const p10 = readEquirectPixelRgb(ctx, (y0 * ctx.width + x1) * ctx.channels);
  const p01 = readEquirectPixelRgb(ctx, (y1 * ctx.width + x0) * ctx.channels);
  const p11 = readEquirectPixelRgb(ctx, (y1 * ctx.width + x1) * ctx.channels);
  for (let k = 0; k < 3; k++) {
    outRgb[dstOffset + k] =
      (p00[k] ?? 0) * (1 - tx) * (1 - ty) +
      (p10[k] ?? 0) * tx * (1 - ty) +
      (p01[k] ?? 0) * (1 - tx) * ty +
      (p11[k] ?? 0) * tx * ty;
  }
}

function packEquirectRgbToHalfRgbaPayload(rgb: Float32Array, faceSize: number) {
  const pixelCount = 6 * faceSize * faceSize;
  const halfRgba = new Uint16Array(pixelCount * 4);
  const oneHalf = float32ToHalf(1);
  for (let i = 0; i < pixelCount; i++) {
    halfRgba[i * 4] = float32ToHalf(rgb[i * 3] ?? 0);
    halfRgba[i * 4 + 1] = float32ToHalf(rgb[i * 3 + 1] ?? 0);
    halfRgba[i * 4 + 2] = float32ToHalf(rgb[i * 3 + 2] ?? 0);
    halfRgba[i * 4 + 3] = oneHalf;
  }
  return {
    faceSize,
    mipCount: 1,
    format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
    data: new Uint8Array(halfRgba.buffer),
  };
}

export function bakeEquirectCubemapPayload(
  image: { width?: number; height?: number; data?: ArrayBufferView } | null | undefined,
  flipY: boolean,
  srgb: boolean,
  nativePrefilter = false,
  prefilter?: (
    baseRgb32f: Float32Array,
    faceSize: number,
  ) => { readonly faceSize: number; readonly mipCount: number; readonly data: Uint8Array },
):
  | {
      readonly faceSize: number;
      readonly mipCount: number;
      readonly format: TextureFormatCode;
      readonly data: Uint8Array;
    }
  | undefined {
  const raw = image?.data;
  if (!raw) return undefined;
  const isUint8 = raw instanceof Uint8Array || raw instanceof Uint8ClampedArray;
  const isHalf = raw instanceof Uint16Array;
  if (!isUint8 && !isHalf && !(raw instanceof Float32Array)) return undefined;
  const width = Math.max(1, Math.floor(image?.width ?? 0));
  const height = Math.max(1, Math.floor(image?.height ?? 0));
  const typed = isUint8
    ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    : (raw as Uint16Array | Float32Array);
  const channels = Math.max(1, Math.min(4, Math.floor(typed.length / (width * height)) || 4));
  const faceSize = isUint8 ? 64 : 128;
  const rgb = new Float32Array(6 * faceSize * faceSize * 3);
  const ctx: EquirectSamplingContext = {
    raw: typed,
    width,
    height,
    channels,
    mode: isUint8 ? 0 : isHalf ? 1 : 2,
    srgb,
    flipY,
  };
  for (let f = 0; f < 6; f++) {
    for (let y = 0; y < faceSize; y++) {
      const v = ((y + 0.5) / faceSize) * 2 - 1;
      for (let x = 0; x < faceSize; x++) {
        const u = ((x + 0.5) / faceSize) * 2 - 1;
        sampleEquirectDirection(
          ctx,
          f,
          u,
          v,
          rgb,
          (f * faceSize * faceSize + y * faceSize + x) * 3,
        );
      }
    }
  }
  if (!nativePrefilter && prefilter !== undefined) {
    const pmrem = prefilter(rgb, faceSize);
    return {
      faceSize: pmrem.faceSize,
      mipCount: pmrem.mipCount,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      data: pmrem.data,
    };
  }
  return packEquirectRgbToHalfRgbaPayload(rgb, faceSize);
}

// ---------------------------------------------------------------------------
// Generic Material Blend / Stencil / Cull / PBR Property Extraction
// ---------------------------------------------------------------------------

const BLEND_FACTOR_MAP = new Map<number, GPUBlendFactor>([
  [200, 'zero'],
  [201, 'one'],
  [202, 'src'],
  [203, 'one-minus-src'],
  [204, 'src-alpha'],
  [205, 'one-minus-src-alpha'],
  [206, 'dst-alpha'],
  [207, 'one-minus-dst-alpha'],
  [208, 'dst'],
  [209, 'one-minus-dst'],
  [210, 'src-alpha-saturated'],
]);

const BLEND_OP_MAP = new Map<number, GPUBlendOperation>([
  [100, 'add'],
  [101, 'subtract'],
  [102, 'reverse-subtract'],
  [103, 'min'],
  [104, 'max'],
]);

const STENCIL_COMPARE_MAP = new Map<number, GPUCompareFunction>([
  [512, 'never'],
  [513, 'less'],
  [514, 'equal'],
  [515, 'less-equal'],
  [516, 'greater'],
  [517, 'not-equal'],
  [518, 'greater-equal'],
  [519, 'always'],
]);

const STENCIL_OP_MAP = new Map<number, GPUStencilOperation>([
  [0, 'zero'],
  [7680, 'keep'],
  [7681, 'replace'],
  [7682, 'increment-clamp'],
  [7683, 'decrement-clamp'],
  [5386, 'invert'],
  [34055, 'increment-wrap'],
  [34056, 'decrement-wrap'],
]);

const REVERSE_Z_DEPTH_COMPARE_MAP = new Map<number, GPUCompareFunction>([
  [0, 'never'],
  [1, 'always'],
  [2, 'greater'],
  [3, 'greater-equal'],
  [4, 'equal'],
  [5, 'less-equal'],
  [6, 'less'],
  [7, 'not-equal'],
]);

export function resolveDepthCompareFunction(depthFunc: number): GPUCompareFunction {
  return REVERSE_Z_DEPTH_COMPARE_MAP.get(depthFunc) ?? 'greater-equal';
}

export interface ResolvedMaterialBlend {
  readonly usesBlending: boolean;
  readonly blendKey: string;
  readonly blendState?: GPUBlendState | undefined;
}

export function canBlendReduceOpaqueAlpha(blendState: GPUBlendState): boolean {
  const op = blendState.alpha.operation ?? 'add';
  if (op === 'subtract' || op === 'reverse-subtract' || op === 'min') return true;
  if (op === 'max') return false;
  return !((blendState.alpha.dstFactor ?? 'zero') === 'one');
}

function makeGpuBlendState(
  srcColor: GPUBlendFactor,
  dstColor: GPUBlendFactor,
  colorOp: GPUBlendOperation,
  srcAlpha: GPUBlendFactor,
  dstAlpha: GPUBlendFactor,
  alphaOp: GPUBlendOperation,
): GPUBlendState {
  return {
    color:
      colorOp === 'min' || colorOp === 'max'
        ? { operation: colorOp }
        : { srcFactor: srcColor, dstFactor: dstColor, operation: colorOp },
    alpha:
      alphaOp === 'min' || alphaOp === 'max'
        ? { operation: alphaOp }
        : { srcFactor: srcAlpha, dstFactor: dstAlpha, operation: alphaOp },
  };
}

const PRESET_BLEND_STATES: Readonly<Record<string, ResolvedMaterialBlend>> = {
  [`${BLEND_NORMAL}:0`]: { usesBlending: true, blendKey: 'normal' },
  [`${BLEND_NORMAL}:1`]: {
    usesBlending: true,
    blendKey: 'normal-pma',
    blendState: makeGpuBlendState(
      'one',
      'one-minus-src-alpha',
      'add',
      'one',
      'one-minus-src-alpha',
      'add',
    ),
  },
  [`${BLEND_ADDITIVE}:0`]: {
    usesBlending: true,
    blendKey: 'additive',
    blendState: makeGpuBlendState('src-alpha', 'one', 'add', 'zero', 'one', 'add'),
  },
  [`${BLEND_ADDITIVE}:1`]: {
    usesBlending: true,
    blendKey: 'additive-pma',
    blendState: makeGpuBlendState('one', 'one', 'add', 'one', 'one', 'add'),
  },
  [`${BLEND_SUBTRACTIVE}:0`]: {
    usesBlending: true,
    blendKey: 'subtractive',
    blendState: makeGpuBlendState('zero', 'one-minus-src', 'add', 'zero', 'one', 'add'),
  },
  [`${BLEND_SUBTRACTIVE}:1`]: {
    usesBlending: true,
    blendKey: 'subtractive',
    blendState: makeGpuBlendState('zero', 'one-minus-src', 'add', 'zero', 'one', 'add'),
  },
  [`${BLEND_MULTIPLY}:0`]: {
    usesBlending: true,
    blendKey: 'multiply',
    blendState: makeGpuBlendState('dst', 'one-minus-src-alpha', 'add', 'zero', 'one', 'add'),
  },
  [`${BLEND_MULTIPLY}:1`]: {
    usesBlending: true,
    blendKey: 'multiply',
    blendState: makeGpuBlendState('dst', 'one-minus-src-alpha', 'add', 'zero', 'one', 'add'),
  },
};

export interface GenericMaterialBlendLike {
  readonly blending: number;
  readonly transparent: boolean;
  readonly premultipliedAlpha: boolean;
  readonly blendSrc: number;
  readonly blendDst: number;
  readonly blendEquation: number;
  readonly blendSrcAlpha: number | null;
  readonly blendDstAlpha: number | null;
  readonly blendEquationAlpha: number | null;
  readonly side: number;
  readonly shadowSide: number | null;
  readonly stencilWrite: boolean;
  readonly stencilFunc: number;
  readonly stencilFail: number;
  readonly stencilZFail: number;
  readonly stencilZPass: number;
  readonly stencilFuncMask: number;
  readonly stencilWriteMask: number;
  readonly stencilRef: number;
  readonly alphaTest: number;
  readonly alphaHash: boolean;
  readonly alphaToCoverage: boolean;
  readonly opacity: number;
  readonly depthFunc: number;
  readonly depthWrite: boolean;
  readonly depthTest: boolean;
  readonly polygonOffset: boolean;
  readonly polygonOffsetUnits: number;
  readonly polygonOffsetFactor: number;
  readonly colorWrite?: boolean;
  readonly toneMapped: boolean;
  readonly vertexColors: boolean;
  readonly name: string;
  readonly version: number;
}

function resolveCustomMaterialBlend(material: GenericMaterialBlendLike): ResolvedMaterialBlend {
  const srcColor = BLEND_FACTOR_MAP.get(material.blendSrc) ?? 'src-alpha';
  const dstColor = BLEND_FACTOR_MAP.get(material.blendDst) ?? 'one-minus-src-alpha';
  const colorOp = BLEND_OP_MAP.get(material.blendEquation) ?? 'add';
  const srcAlpha = BLEND_FACTOR_MAP.get(material.blendSrcAlpha ?? material.blendSrc) ?? 'one';
  const dstAlpha = BLEND_FACTOR_MAP.get(material.blendDstAlpha ?? material.blendDst) ?? 'one';
  const alphaOp = BLEND_OP_MAP.get(material.blendEquationAlpha ?? material.blendEquation) ?? 'add';
  const isIdentityOpaque =
    colorOp === 'add' &&
    srcColor === 'one' &&
    dstColor === 'zero' &&
    alphaOp === 'add' &&
    srcAlpha === 'one' &&
    dstAlpha === 'zero';
  return {
    usesBlending: !isIdentityOpaque,
    blendKey: `custom:${srcColor}:${dstColor}:${colorOp}:${srcAlpha}:${dstAlpha}:${alphaOp}`,
    blendState: makeGpuBlendState(srcColor, dstColor, colorOp, srcAlpha, dstAlpha, alphaOp),
  };
}

export function resolveMaterialBlendState(
  material: GenericMaterialBlendLike,
  preserveOpaqueAlpha = false,
): ResolvedMaterialBlend {
  const mode = material.blending;
  if (mode === BLEND_NONE || (!material.transparent && mode === BLEND_NORMAL)) {
    return { blendKey: 'opaque', usesBlending: false };
  }
  const base =
    mode === BLEND_CUSTOM
      ? resolveCustomMaterialBlend(material)
      : (PRESET_BLEND_STATES[`${mode}:${material.premultipliedAlpha ? 1 : 0}`] ?? {
          blendKey: 'normal',
          usesBlending: true,
        });
  if (!preserveOpaqueAlpha) return base;
  const state =
    base.blendState ??
    makeGpuBlendState(
      'src-alpha',
      'one-minus-src-alpha',
      'add',
      'one',
      'one-minus-src-alpha',
      'add',
    );
  if (!canBlendReduceOpaqueAlpha(state)) return base;
  return {
    usesBlending: base.usesBlending,
    blendKey: `${base.blendKey}:opaque-a`,
    blendState: {
      color: state.color,
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    },
  };
}

export interface ResolvedMaterialStencil {
  readonly stencilWrite: boolean;
  readonly stencilRef: number;
  readonly stencilKey: string;
  readonly depthStencil: KernelDepthStencilDesc | undefined;
}

export function resolveMaterialStencilState(
  material: GenericMaterialBlendLike,
): ResolvedMaterialStencil {
  if (!material.stencilWrite) {
    return {
      stencilWrite: false,
      stencilRef: 0,
      stencilKey: 'none',
      depthStencil: undefined,
    };
  }
  const face: GPUStencilFaceState = {
    compare: STENCIL_COMPARE_MAP.get(material.stencilFunc) ?? 'always',
    failOp: STENCIL_OP_MAP.get(material.stencilFail) ?? 'keep',
    depthFailOp: STENCIL_OP_MAP.get(material.stencilZFail) ?? 'keep',
    passOp: STENCIL_OP_MAP.get(material.stencilZPass) ?? 'keep',
  };
  const readMask = (material.stencilFuncMask ?? 0xff) & 0xff;
  const writeMask = (material.stencilWriteMask ?? 0xff) & 0xff;
  return {
    stencilWrite: true,
    stencilRef: (material.stencilRef ?? 0) & 0xff,
    stencilKey: `${face.compare}:${face.failOp}:${face.depthFailOp}:${face.passOp}:${readMask}:${writeMask}`,
    depthStencil: {
      format: 'depth24plus-stencil8',
      stencilFront: face,
      stencilBack: face,
      stencilReadMask: readMask,
      stencilWriteMask: writeMask,
    },
  };
}

export function resolveShadowCullMode(
  material: Pick<GenericMaterialBlendLike, 'side' | 'shadowSide'>,
  mirrored = false,
): FaceCullMode {
  if (
    material.shadowSide === SIDE_DOUBLE ||
    (material.shadowSide == null && material.side === SIDE_DOUBLE)
  ) {
    return 'none';
  }
  const frontShadow =
    material.shadowSide != null ? material.shadowSide === SIDE_BACK : material.side !== SIDE_BACK;
  return frontShadow !== mirrored ? 'front' : 'back';
}

export function isTwoPassDoubleSideTransparent(material: GenericMaterialBlendLike): boolean {
  if (material.side !== SIDE_DOUBLE) return false;
  const extra = material as { forceSinglePass?: boolean; transmission?: number };
  if (extra.forceSinglePass) return false;
  return (
    material.transparent ||
    resolveMaterialBlendState(material).usesBlending ||
    (extra.transmission ?? 0) > 0
  );
}

export const NORMAL_MATERIAL_SURFACE_WGSL =
  'let norm_vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz); let norm_srgb = saturate(norm_vn * 0.5 + vec3<f32>(0.5)); base = pow((norm_srgb + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)) / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0); alpha = saturate(u_mat.albedo.a * in.tint.a);';

export const SHADOW_DEPTH_STENCIL_DESC: KernelDepthStencilDesc = {
  format: 'depth32float',
  depthWriteEnabled: true,
  depthCompare: 'greater-equal',
  depthBias: 0,
  depthBiasSlopeScale: 0,
  depthBiasClamp: 0,
};

export const SPRITE_QUAD_VERTICES = new Float32Array([
  -0.5, -0.5, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0.5, -0.5, 0, 0, 0, 1, 1, 0, 1, 0, 0, 1, 0.5, 0.5, 0, 0,
  0, 1, 1, 1, 1, 0, 0, 1, -0.5, 0.5, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1,
]);

export const STANDARD_MATERIAL_TEXTURE_NAMES = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
] as const;

export const MATERIAL_EXTENDED_TEXTURE_SLOTS: readonly [string, string, ExtendedTextureSlotName][] =
  [
    ['map', 'baseColorTextureKey', 'baseColorTexture'],
    ['normalMap', 'normalTextureKey', 'normalTexture'],
    ['emissiveMap', 'emissiveTextureKey', 'emissiveTexture'],
    ['aoMap', 'occlusionTextureKey', 'occlusionTexture'],
    ['alphaMap', 'alphaTextureKey', 'alphaTexture'],
    ['bumpMap', 'bumpTextureKey', 'bumpTexture'],
    ['displacementMap', 'displacementTextureKey', 'displacementTexture'],
    ['lightMap', 'lightMapTextureKey', 'lightMapTexture'],
    ['clearcoatMap', 'clearcoatTextureKey', 'clearcoatTexture'],
    ['clearcoatRoughnessMap', 'clearcoatRoughnessTextureKey', 'clearcoatRoughnessTexture'],
    ['clearcoatNormalMap', 'clearcoatNormalTextureKey', 'clearcoatNormalTexture'],
    ['sheenColorMap', 'sheenColorTextureKey', 'sheenColorTexture'],
    ['sheenRoughnessMap', 'sheenRoughnessTextureKey', 'sheenRoughnessTexture'],
    ['iridescenceMap', 'iridescenceTextureKey', 'iridescenceTexture'],
    ['iridescenceThicknessMap', 'iridescenceThicknessTextureKey', 'iridescenceThicknessTexture'],
    ['anisotropyMap', 'anisotropyTextureKey', 'anisotropyTexture'],
    ['specularIntensityMap', 'specularTextureKey', 'specularTexture'],
    ['specularColorMap', 'specularColorTextureKey', 'specularColorTexture'],
    ['specularMap', 'specularColorTextureKey', 'specularColorTexture'],
    ['transmissionMap', 'transmissionTextureKey', 'transmissionTexture'],
    ['thicknessMap', 'thicknessTextureKey', 'thicknessTexture'],
    ['gradientMap', 'gradientMapTextureKey', 'gradientMap'],
    ['matcap', 'matcapTextureKey', 'matcapTexture'],
  ];

const SHADING_MODEL_TAGS: readonly [string, KernelShadingModel][] = [
  ['isShadowMaterial', 'shadow-catcher'],
  ['isMeshDepthMaterial', 'depth'],
  ['isMeshDistanceMaterial', 'distance'],
  ['isMeshToonMaterial', 'toon'],
  ['isMeshPhongMaterial', 'phong'],
  ['isMeshLambertMaterial', 'lambert'],
  ['isMeshLambertNodeMaterial', 'lambert'],
  ['isMeshMatcapMaterial', 'matcap'],
  ['isMeshPhysicalMaterial', 'physical'],
  ['isMeshPhysicalNodeMaterial', 'physical'],
];

export const MATERIAL_NUMERIC_SCALARS: readonly [string, string][] = [
  ['aoMapIntensity', 'occlusionStrength'],
  ['lightMapIntensity', 'lightMapIntensity'],
  ['bumpScale', 'bumpScale'],
  ['displacementScale', 'displacementScale'],
  ['displacementBias', 'displacementBias'],
  ['sheenRoughness', 'sheenRoughness'],
  ['iridescenceIOR', 'iridescenceIor'],
  ['anisotropyRotation', 'anisotropyRotation'],
  ['specularIntensity', 'specularIntensity'],
  ['ior', 'ior'],
  ['shininess', 'phongShininess'],
];

export const MATERIAL_POSITIVE_SCALARS: readonly [string, string][] = [
  ['sheen', 'sheen'],
  ['iridescence', 'iridescence'],
  ['anisotropy', 'anisotropy'],
  ['anisotropy', 'anisotropyStrength'],
  ['diffuseTransmission', 'diffuseTransmission'],
];

export const MATERIAL_RGB_SCALARS: readonly [string, string][] = [
  ['sheenColor', 'sheenColor'],
  ['specularColor', 'specularColor'],
  ['specular', 'phongSpecularColor'],
  ['diffuseTransmissionColor', 'diffuseTransmissionColor'],
];

const PRIMITIVE_MATERIAL_TAGS = [
  'isSpriteMaterial',
  'isLineBasicMaterial',
  'isLineDashedMaterial',
  'isPointsMaterial',
] as const;

const UNLIT_MATERIAL_TAGS = [
  'isMeshBasicMaterial',
  'isMeshBasicNodeMaterial',
  'isMeshNormalMaterial',
  'isMeshNormalNodeMaterial',
] as const;

export function finiteNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function extractColorRgb(
  color: unknown,
  scale = 1,
  fallback: readonly [number, number, number] = [1, 1, 1],
): [number, number, number] {
  if (color && typeof color === 'object' && 'r' in color) {
    const rgb = color as { r: number; g: number; b: number };
    return [rgb.r * scale, rgb.g * scale, rgb.b * scale];
  }
  return [fallback[0] * scale, fallback[1] * scale, fallback[2] * scale];
}

function readIridescenceMin(source: Record<string, unknown>): number | undefined {
  const direct = finiteNumberOrUndefined(source.iridescenceThicknessMinimum);
  if (direct !== undefined) return direct;
  return (source.iridescenceThicknessRange as readonly [number, number] | undefined)?.[0];
}

function readIridescenceMax(source: Record<string, unknown>): number | undefined {
  const direct = finiteNumberOrUndefined(source.iridescenceThicknessMaximum);
  if (direct !== undefined) return direct;
  return (source.iridescenceThicknessRange as readonly [number, number] | undefined)?.[1];
}

function applyPhysicalMaterialScalars(
  source: Record<string, unknown>,
  hasTransmission: boolean,
  rawTransmission: number,
  target: Record<string, unknown>,
): void {
  const iridMin = readIridescenceMin(source);
  const iridMax = readIridescenceMax(source);
  if (iridMin !== undefined) target.iridescenceThicknessMin = iridMin;
  if (iridMax !== undefined) target.iridescenceThicknessMax = iridMax;
  if (typeof source.clearcoat === 'number' && source.clearcoat > 0) {
    const cns = source.clearcoatNormalScale as { x?: number; y?: number } | undefined;
    target.clearcoat = source.clearcoat;
    target.clearcoatEnabled = true;
    target.clearcoatRoughness = finiteNumberOrUndefined(source.clearcoatRoughness) ?? 0;
    if (cns) target.clearcoatNormalScale = [cns.x ?? 1, cns.y ?? 1];
  }
  if (hasTransmission) {
    target.transmission = Math.max(rawTransmission, 0.001);
    target.thickness = finiteNumberOrUndefined(source.thickness) ?? 0;
    target.attenuationDistance = finiteNumberOrUndefined(source.attenuationDistance);
    const dispersion = finiteNumberOrUndefined(source.dispersion);
    if (dispersion !== undefined && dispersion > 0) target.dispersion = dispersion;
    if (source.attenuationColor) target.attenuationColor = extractColorRgb(source.attenuationColor);
  }
}

export function applyStandardMaterialScalars(
  source: Record<string, unknown>,
  hasTransmission: boolean,
  rawTransmission: number,
  target: Record<string, unknown>,
): void {
  for (const [srcKey, dstKey] of MATERIAL_NUMERIC_SCALARS) {
    const val = source[srcKey];
    if (typeof val === 'number' && Number.isFinite(val)) target[dstKey] = val;
  }
  for (const [srcKey, dstKey] of MATERIAL_POSITIVE_SCALARS) {
    const val = source[srcKey];
    if (typeof val === 'number' && val > 0) target[dstKey] = val;
  }
  for (const [srcKey, dstKey] of MATERIAL_RGB_SCALARS) {
    const val = source[srcKey];
    if (val && typeof val === 'object' && 'r' in val) target[dstKey] = extractColorRgb(val);
  }
  const normalScale = source.normalScale as { x?: number; y?: number } | undefined;
  if (normalScale) {
    target.normalScale = normalScale.x;
    target.normalScaleY = normalScale.y;
  }
  if (source.normalMapType !== undefined && source.normalMapType !== TANGENT_SPACE_NORMAL) {
    target.normalMapSpace = 'object';
  }
  if (source.bumpMap) target.hasBumpMap = true;
  if (source.depthPacking === RGBA_DEPTH_PACKING) target.depthPacking = 'rgba';
  applyPhysicalMaterialScalars(source, hasTransmission, rawTransmission, target);
}

function resolveSurfaceCullMode(
  side: number,
  doubleSided: boolean,
  mirrored: boolean,
  override?: 'back' | 'front',
): FaceCullMode {
  if (override) {
    if (!mirrored) return override;
    return override === 'back' ? 'front' : 'back';
  }
  if (doubleSided) return 'none';
  return (side === SIDE_BACK) !== mirrored ? 'front' : 'back';
}

export interface ClassifiedMaterialSurface {
  readonly isNorm: boolean;
  readonly unlit: boolean;
  readonly doubleSided: boolean;
  readonly cullMode: FaceCullMode;
  readonly rawTrans: number;
  readonly hasTrans: boolean;
  readonly transparent: boolean;
  readonly alphaCutoff: number;
  readonly alphaHash: boolean;
  readonly colorWrite: boolean;
  readonly masked: boolean;
  readonly shadingModel: KernelShadingModel;
  readonly queue: number;
}

export function classifyMaterialSurface(
  material: GenericMaterialBlendLike,
  record: Record<string, unknown>,
  usesBlending: boolean,
  mirrored: boolean,
  cullOverride?: 'back' | 'front',
): ClassifiedMaterialSurface {
  const isNorm = Boolean(record.isMeshNormalMaterial || record.isMeshNormalNodeMaterial);
  const isPrimitive = PRIMITIVE_MATERIAL_TAGS.some((tag) => Boolean(record[tag]));
  const unlit = isPrimitive || UNLIT_MATERIAL_TAGS.some((tag) => Boolean(record[tag]));
  const doubleSided = cullOverride ? false : material.side === SIDE_DOUBLE || isPrimitive;
  const rawTrans = finiteNumberOrUndefined(record.transmission) ?? 0;
  const cullMode = resolveSurfaceCullMode(material.side, doubleSided, mirrored, cullOverride);
  const hasTrans = rawTrans > 0 || record.transmissionNode != null || record.backdropNode != null;
  const transparent =
    material.transparent || usesBlending || hasTrans || Boolean(record.isShadowMaterial);
  const alphaCutoff = material.alphaTest > 0 ? material.alphaTest : 0;
  const alphaHash = material.alphaHash === true;
  const colorWrite = material.colorWrite !== false;
  const masked = !transparent && (alphaCutoff > 0 || alphaHash);
  const shadingModel: KernelShadingModel = unlit
    ? 'unlit'
    : (SHADING_MODEL_TAGS.find(([tag]) => Boolean(record[tag]))?.[1] ?? 'standard');
  const queue = transparent
    ? 3000
    : !colorWrite && material.stencilWrite
      ? 1900
      : masked
        ? 2450
        : 2000;
  return {
    isNorm,
    unlit,
    doubleSided,
    cullMode,
    rawTrans,
    hasTrans,
    transparent,
    alphaCutoff,
    alphaHash,
    colorWrite,
    masked,
    shadingModel,
    queue,
  };
}

export function buildBaseStandardMaterialInput(
  key: string,
  material: GenericMaterialBlendLike,
  record: Record<string, unknown>,
  flags: ClassifiedMaterialSurface,
  skinned: boolean,
  mirrored: boolean,
  topology: KernelPrimitiveTopology,
  blend: ResolvedMaterialBlend,
  depthCompare: GPUCompareFunction,
  envMapIntensity: number,
  missingNormals: boolean,
): Record<string, unknown> {
  const baseRgb = extractColorRgb(record.color);
  const noBlending =
    material.blending === BLEND_NONE ||
    (flags.hasTrans && !material.transparent && !blend.usesBlending);
  return {
    key,
    shadingModel: flags.shadingModel,
    baseColor: [baseRgb[0], baseRgb[1], baseRgb[2], finiteNumberOrUndefined(material.opacity) ?? 1],
    roughness: finiteNumberOrUndefined(record.roughness) ?? 1,
    metallic: finiteNumberOrUndefined(record.metalness) ?? 0,
    emissive: extractColorRgb(
      record.emissive,
      finiteNumberOrUndefined(record.emissiveIntensity) ?? 1,
      [0, 0, 0],
    ),
    envMapIntensity,
    preserveFragmentDiscard: true,
    alphaMode: flags.transparent ? 'blend' : flags.masked ? 'mask' : 'opaque',
    alphaCutoff: flags.alphaCutoff,
    alphaTextureChannel: record.alphaMap ? 0 : undefined,
    alphaHash: material.alphaHash === true,
    alphaToCoverage: material.alphaToCoverage === true,
    transparent: flags.transparent,
    doubleSided: flags.doubleSided,
    unlit: flags.unlit,
    fog: record.fog !== false,
    toneMapped: material.toneMapped !== false,
    vertexColors: material.vertexColors === true,
    // Point billboards are expanded to triangles but still carry inline colors.
    // Native points and lines likewise have only the interleaved vertex buffer.
    interleavedVertexColors:
      material.vertexColors === true &&
      (topology !== 'triangle-list' || record.isPointsMaterial === true)
        ? true
        : undefined,
    flatShading: record.flatShading === true || missingNormals,
    premultipliedAlpha: material.premultipliedAlpha === true,
    additive: material.blending === BLEND_ADDITIVE,
    noBlending,
    mirroredFrontFace: mirrored && !flags.doubleSided,
    cullMode: flags.cullMode,
    depthWrite: material.depthWrite !== false,
    depthTest: material.depthTest !== false,
    depthCompare,
    depthBias: material.polygonOffset ? material.polygonOffsetUnits : undefined,
    depthBiasSlopeScale: material.polygonOffset ? material.polygonOffsetFactor : undefined,
    queue: flags.queue,
    skinned,
    primitiveTopology: topology,
    label: material.name || key,
  };
}

export function computeStandardMaterialSignature(
  material: GenericMaterialBlendLike,
  record: Record<string, unknown>,
  variantKey: string,
  blend: ResolvedMaterialBlend,
  stencil: ResolvedMaterialStencil,
  flags: ClassifiedMaterialSurface,
  shadowCull: FaceCullMode,
  depthCompare: GPUCompareFunction,
  envMapIntensity: number,
  extendedSig: string | undefined,
  tslKey: string | undefined,
  opaqueDepthId: number | undefined,
  textureGenerations: readonly { readonly tex: { readonly id: number }; readonly gen: number }[],
): string {
  const numPart = MATERIAL_NUMERIC_SCALARS.map(([prop]) => record[prop]).join(',');
  const posPart = MATERIAL_POSITIVE_SCALARS.map(([prop]) => record[prop]).join(',');
  const rgbPart = MATERIAL_RGB_SCALARS.map(([prop]) =>
    extractColorRgb(record[prop]).join(','),
  ).join('|');
  const emissivePart = extractColorRgb(
    record.emissive,
    finiteNumberOrUndefined(record.emissiveIntensity) ?? 1,
    [0, 0, 0],
  ).join(',');
  const texGenPart = textureGenerations.map((entry) => `${entry.tex.id}@${entry.gen}`).join(';');
  return `${material.version}|${variantKey}|${blend.blendKey}|${stencil.stencilKey}:${stencil.stencilRef}|${flags.cullMode}:${shadowCull}|${flags.shadingModel}|${extractColorRgb(record.color).join(',')}:${material.opacity}|${record.roughness}:${record.metalness}:${record.clearcoat}:${record.clearcoatRoughness}:${record.transmission}:${record.thickness}:${record.dispersion}|${numPart}|${posPart}|${rgbPart}|${emissivePart}|${envMapIntensity.toFixed(4)}|${flags.alphaCutoff}|${material.depthWrite}:${material.depthTest}:${depthCompare}:${material.polygonOffset}:${material.polygonOffsetUnits}:${material.polygonOffsetFactor}|${material.toneMapped}:${material.vertexColors}:${record.flatShading}:${record.fog}:${material.colorWrite !== false}|${extendedSig ?? ''}|${tslKey ?? ''}|${opaqueDepthId ?? 0}|${texGenPart}`;
}

export const MATERIAL_PROP_SNAPSHOT_LENGTH = 84;

function writeRgbToSnapshot(
  color: unknown,
  fallback: number,
  out: Float64Array,
  offset: number,
): number {
  if (color && typeof color === 'object' && 'r' in color) {
    const rgb = color as { r: number; g: number; b: number };
    out[offset] = rgb.r;
    out[offset + 1] = rgb.g;
    out[offset + 2] = rgb.b;
  } else {
    out[offset] = fallback;
    out[offset + 1] = fallback;
    out[offset + 2] = fallback;
  }
  return offset + 3;
}

function writePhysicalSnapshotScalars(
  record: Record<string, unknown>,
  envMapIntensity: number,
  out: Float64Array,
  startOffset: number,
): number {
  let idx = writeRgbToSnapshot(record.color, 1, out, startOffset);
  out[idx++] = Number(record.roughness ?? 1);
  out[idx++] = Number(record.metalness ?? 0);
  idx = writeRgbToSnapshot(record.emissive, 0, out, idx);
  out[idx++] = Number(record.emissiveIntensity ?? 1);
  out[idx++] = envMapIntensity;
  out[idx++] = Number(record.clearcoat ?? 0);
  out[idx++] = Number(record.clearcoatRoughness ?? 0);
  out[idx++] = Number(record.transmission ?? 0);
  out[idx++] = Number(record.thickness ?? 0);
  out[idx++] = Number(record.attenuationDistance ?? -1);
  idx = writeRgbToSnapshot(record.attenuationColor, 1, out, idx);
  out[idx++] = readIridescenceMin(record) ?? 0;
  out[idx++] = readIridescenceMax(record) ?? 0;
  const cns = record.clearcoatNormalScale as { x?: number; y?: number } | undefined;
  out[idx++] = Number(cns?.x ?? 1);
  out[idx++] = Number(cns?.y ?? 1);
  for (const [prop] of MATERIAL_NUMERIC_SCALARS) out[idx++] = Number(record[prop] ?? -1);
  for (const [prop] of MATERIAL_POSITIVE_SCALARS) out[idx++] = Number(record[prop] ?? 0);
  for (const [prop] of MATERIAL_RGB_SCALARS) {
    idx = writeRgbToSnapshot(record[prop], -1, out, idx);
  }
  out[idx++] = Number(record.dispersion ?? 0);
  return idx;
}

function packMaterialBooleanBits(
  material: GenericMaterialBlendLike & { readonly alphaToCoverage?: boolean },
  record: Record<string, unknown>,
): number {
  let bits = 0;
  if (material.premultipliedAlpha) bits |= 1;
  if (material.transparent) bits |= 2;
  if (material.alphaHash) bits |= 4;
  if (material.alphaToCoverage) bits |= 8;
  if (material.depthWrite !== false) bits |= 16;
  if (material.depthTest !== false) bits |= 32;
  if (material.polygonOffset) bits |= 64;
  if (material.toneMapped !== false) bits |= 128;
  if (material.vertexColors) bits |= 256;
  if (record.flatShading === true) bits |= 512;
  if (record.fog !== false) bits |= 1024;
  if (material.stencilWrite) bits |= 2048;
  if (material.colorWrite !== false) bits |= 4096;
  return bits;
}

function writeStencilAndNormalSnapshot(
  material: GenericMaterialBlendLike,
  record: Record<string, unknown>,
  out: Float64Array,
  startOffset: number,
): number {
  let idx = startOffset;
  if (material.stencilWrite) {
    out[idx++] =
      ((material.stencilRef ?? 0) & 0xff) |
      (((material.stencilFuncMask ?? 0xff) & 0xff) << 8) |
      (((material.stencilWriteMask ?? 0xff) & 0xff) << 16);
    out[idx++] = material.stencilFunc ?? 0;
    out[idx++] = material.stencilFail ?? 0;
    out[idx++] = material.stencilZFail ?? 0;
    out[idx++] = material.stencilZPass ?? 0;
  } else {
    out.fill(0, idx, idx + 5);
    idx += 5;
  }
  const ns = record.normalScale as { x?: number; y?: number } | undefined;
  out[idx++] = Number(ns?.x ?? 1);
  out[idx++] = Number(ns?.y ?? 1);
  out[idx++] = Number(record.normalMapType ?? -1);
  out[idx++] = Number(record.depthPacking ?? -1);
  return idx;
}

export function writeMaterialPropertySnapshot(
  material: GenericMaterialBlendLike & {
    readonly shadowSide?: number | null;
    readonly depthFunc?: number;
    readonly alphaToCoverage?: boolean;
  },
  record: Record<string, unknown>,
  envMapIntensity: number,
  out: Float64Array,
): void {
  let idx = 0;
  out[idx++] = material.version;
  out[idx++] = material.side;
  out[idx++] = material.shadowSide ?? -1;
  out[idx++] = material.blending;
  out[idx++] = material.blendSrc;
  out[idx++] = material.blendDst;
  out[idx++] = material.blendEquation;
  out[idx++] = material.blendSrcAlpha ?? -1;
  out[idx++] = material.blendDstAlpha ?? -1;
  out[idx++] = material.blendEquationAlpha ?? -1;
  out[idx++] = material.opacity;
  out[idx++] = material.alphaTest;
  out[idx++] = material.depthFunc ?? -1;
  out[idx++] = material.polygonOffsetUnits;
  out[idx++] = material.polygonOffsetFactor;
  out[idx++] = packMaterialBooleanBits(material, record);
  idx = writeStencilAndNormalSnapshot(material, record, out, idx);
  writePhysicalSnapshotScalars(record, envMapIntensity, out, idx);
}

export function materialPropertySnapshotsMatch(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export const MATERIAL_TSL_NODE_ROOT_PROPS = [
  'colorNode',
  'opacityNode',
  'maskNode',
  'alphaTestNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'aoNode',
  'emissiveNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'clearcoatNormalNode',
  'sheenNode',
  'sheenRoughnessNode',
  'iridescenceNode',
  'iridescenceIORNode',
  'iridescenceThicknessNode',
  'specularIntensityNode',
  'specularColorNode',
  'iorNode',
  'transmissionNode',
  'thicknessNode',
  'anisotropyNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'outputNode',
  'depthNode',
  'envNode',
  'lightsNode',
  'backdropNode',
  'backdropAlphaNode',
  'castShadowNode',
  'receivedShadowNode',
] as const;

const COMPACT_TSL_ROOT_SNAP_LENGTH = 20;

function hasAnyPhysicalTslLobeRoot(record: Record<string, unknown>): boolean {
  if (record.isMeshPhysicalNodeMaterial === true || record.type === 'MeshPhysicalNodeMaterial') {
    return true;
  }
  for (let i = 9; i <= 22; i++) {
    if (record[MATERIAL_TSL_NODE_ROOT_PROPS[i] as string] != null) return true;
  }
  return false;
}

function captureCompactTslRootSnapshot(record: Record<string, unknown>): readonly unknown[] {
  const snap = new Array<unknown>(COMPACT_TSL_ROOT_SNAP_LENGTH);
  for (let i = 0; i < 9; i++) {
    snap[i] = record[MATERIAL_TSL_NODE_ROOT_PROPS[i] as string] ?? null;
  }
  for (let i = 23; i < 34; i++) {
    snap[i - 14] = record[MATERIAL_TSL_NODE_ROOT_PROPS[i] as string] ?? null;
  }
  return snap;
}

export function captureMaterialTslRootSnapshot(
  record: Record<string, unknown>,
): readonly unknown[] | undefined {
  let hasAny = record.isNodeMaterial === true;
  if (!hasAny) {
    for (let i = 0; i < MATERIAL_TSL_NODE_ROOT_PROPS.length; i++) {
      const prop = MATERIAL_TSL_NODE_ROOT_PROPS[i] as string;
      if (record[prop] != null) {
        hasAny = true;
        break;
      }
    }
  }
  if (!hasAny) return undefined;
  if (!hasAnyPhysicalTslLobeRoot(record)) {
    return captureCompactTslRootSnapshot(record);
  }
  const snap = new Array<unknown>(MATERIAL_TSL_NODE_ROOT_PROPS.length);
  for (let i = 0; i < MATERIAL_TSL_NODE_ROOT_PROPS.length; i++) {
    snap[i] = record[MATERIAL_TSL_NODE_ROOT_PROPS[i] as string] ?? null;
  }
  return snap;
}

const CLASSIC_NON_NODE_MAT_TYPES = new Set([
  'MeshStandardMaterial',
  'MeshPhysicalMaterial',
  'MeshBasicMaterial',
  'MeshLambertMaterial',
  'MeshPhongMaterial',
  'MeshToonMaterial',
  'MeshMatcapMaterial',
  'MeshDepthMaterial',
  'MeshNormalMaterial',
  'PointsMaterial',
  'LineBasicMaterial',
  'LineDashedMaterial',
  'SpriteMaterial',
  'ShadowMaterial',
]);

function matchTslCoreRoots(r: Record<string, unknown>, p: readonly unknown[]): boolean {
  return (
    (r.colorNode ?? null) === p[0] &&
    (r.opacityNode ?? null) === p[1] &&
    (r.maskNode ?? null) === p[2] &&
    (r.alphaTestNode ?? null) === p[3] &&
    (r.normalNode ?? null) === p[4] &&
    (r.roughnessNode ?? null) === p[5] &&
    (r.metalnessNode ?? null) === p[6] &&
    (r.aoNode ?? null) === p[7] &&
    (r.emissiveNode ?? null) === p[8]
  );
}

function matchTslLobeRootsA(r: Record<string, unknown>, p: readonly unknown[]): boolean {
  return (
    (r.clearcoatNode ?? null) === p[9] &&
    (r.clearcoatRoughnessNode ?? null) === p[10] &&
    (r.clearcoatNormalNode ?? null) === p[11] &&
    (r.sheenNode ?? null) === p[12] &&
    (r.sheenRoughnessNode ?? null) === p[13] &&
    (r.iridescenceNode ?? null) === p[14] &&
    (r.iridescenceIORNode ?? null) === p[15] &&
    (r.iridescenceThicknessNode ?? null) === p[16]
  );
}

function matchTslLobeRootsB(r: Record<string, unknown>, p: readonly unknown[]): boolean {
  return (
    (r.specularIntensityNode ?? null) === p[17] &&
    (r.specularColorNode ?? null) === p[18] &&
    (r.iorNode ?? null) === p[19] &&
    (r.transmissionNode ?? null) === p[20] &&
    (r.thicknessNode ?? null) === p[21] &&
    (r.anisotropyNode ?? null) === p[22] &&
    (r.positionNode ?? null) === p[23] &&
    (r.vertexNode ?? null) === p[24]
  );
}

function matchTslStageRootsHead(
  r: Record<string, unknown>,
  p: readonly unknown[],
  base: number,
): boolean {
  return (
    (r.positionNode ?? null) === p[base] &&
    (r.vertexNode ?? null) === p[base + 1] &&
    (r.fragmentNode ?? null) === p[base + 2] &&
    (r.outputNode ?? null) === p[base + 3] &&
    (r.depthNode ?? null) === p[base + 4] &&
    (r.envNode ?? null) === p[base + 5]
  );
}

function matchTslStageRootsAt(
  r: Record<string, unknown>,
  p: readonly unknown[],
  base: number,
): boolean {
  if (!matchTslStageRootsHead(r, p, base)) return false;
  return (
    (r.lightsNode ?? null) === p[base + 6] &&
    (r.backdropNode ?? null) === p[base + 7] &&
    (r.backdropAlphaNode ?? null) === p[base + 8] &&
    (r.castShadowNode ?? null) === p[base + 9] &&
    (r.receivedShadowNode ?? null) === p[base + 10]
  );
}

const NULL_TSL_ROOT_SNAP: readonly null[] = new Array<null>(
  MATERIAL_TSL_NODE_ROOT_PROPS.length,
).fill(null);

export function doesMaterialTslRootSnapshotMatch(
  record: Record<string, unknown>,
  prev: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined) {
    const t = record.type;
    if (
      record.isNodeMaterial !== true &&
      (t === 'MeshStandardMaterial' ||
        t === 'MeshBasicMaterial' ||
        t === 'MeshPhysicalMaterial' ||
        CLASSIC_NON_NODE_MAT_TYPES.has(t as string))
    ) {
      return record.colorNode == null && record.positionNode == null && record.opacityNode == null;
    }
    return (
      matchTslCoreRoots(record, NULL_TSL_ROOT_SNAP) &&
      matchTslLobeRootsA(record, NULL_TSL_ROOT_SNAP) &&
      matchTslLobeRootsB(record, NULL_TSL_ROOT_SNAP) &&
      matchTslStageRootsAt(record, NULL_TSL_ROOT_SNAP, 23)
    );
  }
  if (prev.length === COMPACT_TSL_ROOT_SNAP_LENGTH) {
    return matchTslCoreRoots(record, prev) && matchTslStageRootsAt(record, prev, 9);
  }
  return (
    matchTslCoreRoots(record, prev) &&
    matchTslLobeRootsA(record, prev) &&
    matchTslLobeRootsB(record, prev) &&
    matchTslStageRootsAt(record, prev, 23)
  );
}

export function computeStandardTextureSlotMask(record: Record<string, unknown>): number {
  let mask = (record.roughnessMap ? 1 : 0) | (record.metalnessMap ? 2 : 0);
  for (let i = 0; i < MATERIAL_EXTENDED_TEXTURE_SLOTS.length; i++) {
    const slot = MATERIAL_EXTENDED_TEXTURE_SLOTS[i];
    if (slot && record[slot[0]]) mask |= 1 << (i + 2);
  }
  return mask;
}

interface AutoUvTransformFields {
  readonly offset?: { readonly x: number; readonly y: number };
  readonly repeat?: { readonly x: number; readonly y: number };
  readonly center?: { readonly x: number; readonly y: number };
  readonly rotation?: number;
}

const STD_TEX_PROP_CODES: Readonly<Record<string, number>> = {
  map: 0,
  normalMap: 1,
  roughnessMap: 2,
  metalnessMap: 3,
  emissiveMap: 4,
  aoMap: 5,
  alphaMap: 6,
  bumpMap: 7,
  displacementMap: 8,
  lightMap: 9,
};

export function readStandardTextureSlotProp(
  record: Record<string, unknown>,
  propCode: number,
  prop: string,
): unknown {
  switch (propCode) {
    case 0:
      return record.map;
    case 1:
      return record.normalMap;
    case 2:
      return record.roughnessMap;
    case 3:
      return record.metalnessMap;
    case 4:
      return record.emissiveMap;
    case 5:
      return record.aoMap;
    case 6:
      return record.alphaMap;
    case 7:
      return record.bumpMap;
    case 8:
      return record.displacementMap;
    case 9:
      return record.lightMap;
    default:
      return record[prop];
  }
}

export interface StandardTextureSlotSnapshot<TTex, TRt = unknown> {
  readonly prop: string;
  readonly propCode: number;
  readonly tex: TTex;
  readonly texVer: number;
  readonly rt?: TRt | undefined;
  readonly gen: number;
  readonly samplerKey: string;
  readonly channel: number;
  readonly flipY: boolean;
  readonly uv: readonly [number, number, number, number, number, number];
  readonly autoUv: boolean;
  readonly ox: number;
  readonly oy: number;
  readonly rx: number;
  readonly ry: number;
  readonly cx: number;
  readonly cy: number;
  readonly rot: number;
}

export function captureStandardTextureSlotSnapshot<
  TTex extends GenericUvMatrixTextureLike & {
    readonly channel: number;
    readonly flipY: boolean;
    readonly version?: number;
  },
  TRt = unknown,
>(
  prop: string,
  tex: TTex,
  gen: number,
  samplerKey: string,
  rt?: TRt,
): StandardTextureSlotSnapshot<TTex, TRt> {
  const autoFields = tex as unknown as AutoUvTransformFields;
  const hasAuto =
    tex.matrixAutoUpdate === true &&
    autoFields.offset !== undefined &&
    autoFields.repeat !== undefined &&
    autoFields.center !== undefined &&
    typeof autoFields.rotation === 'number';
  return {
    prop,
    propCode: STD_TEX_PROP_CODES[prop] ?? -1,
    tex,
    texVer: tex.version ?? -1,
    rt,
    gen,
    samplerKey,
    channel: tex.channel,
    flipY: Boolean(tex.flipY),
    uv: packUvTransformMatrix(tex),
    autoUv: hasAuto,
    ox: hasAuto ? autoFields.offset.x : 0,
    oy: hasAuto ? autoFields.offset.y : 0,
    rx: hasAuto ? autoFields.repeat.x : 1,
    ry: hasAuto ? autoFields.repeat.y : 1,
    cx: hasAuto ? autoFields.center.x : 0,
    cy: hasAuto ? autoFields.center.y : 0,
    rot: hasAuto ? autoFields.rotation : 0,
  };
}

const IDENTITY_UV_MATRIX: readonly [number, number, number, number, number, number] = [
  1, 0, 0, 1, 0, 0,
];
const UV_MATRIX_INDICES = [0, 1, 3, 4, 6, 7] as const;

function doesUvMatrixMatchElements(
  elements: ArrayLike<number> | undefined,
  expected: readonly [number, number, number, number, number, number],
): boolean {
  if (!elements) {
    return expected.every((val, idx) => Object.is(val, IDENTITY_UV_MATRIX[idx]));
  }
  for (let i = 0; i < UV_MATRIX_INDICES.length; i++) {
    const matIdx = UV_MATRIX_INDICES[i] as number;
    const fallback = IDENTITY_UV_MATRIX[i] as number;
    if (!Object.is(Number(elements[matIdx] ?? fallback), expected[i])) return false;
  }
  return true;
}

export function doesStandardTextureSlotMatch<
  TTex extends GenericUvMatrixTextureLike & { readonly channel: number; readonly flipY: boolean },
>(tex: TTex, gen: number, samplerKey: string, snap: StandardTextureSlotSnapshot<TTex>): boolean {
  if (
    gen !== snap.gen ||
    samplerKey !== snap.samplerKey ||
    tex.channel !== snap.channel ||
    Boolean(tex.flipY) !== snap.flipY
  ) {
    return false;
  }
  if (snap.autoUv && tex.matrixAutoUpdate === true) {
    const autoTex = tex as unknown as AutoUvTransformFields;
    const off = autoTex.offset;
    const rep = autoTex.repeat;
    const cen = autoTex.center;
    if (!off || !rep || !cen) return false;
    return (
      off.x === snap.ox &&
      off.y === snap.oy &&
      rep.x === snap.rx &&
      rep.y === snap.ry &&
      autoTex.rotation === snap.rot &&
      cen.x === snap.cx &&
      cen.y === snap.cy
    );
  }
  if (tex.matrixAutoUpdate) tex.updateMatrix?.();
  return doesUvMatrixMatchElements(tex.matrix?.elements, snap.uv);
}

export type CleanStandardMaterialInput = KernelStandardMaterialInput;

import type {
  KernelExtendedTextureSlotInput,
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardMaterialCustomBinding,
} from '@forgeax/engine-shader/kernel-frame';
import { buildKernel4BglCustomShadowWgsl, buildKernel4BglCustomSurfaceWgsl } from './index.js';
import {
  COMPACT_WGSL_FLAG_NO_TRANSPARENT_AERIAL,
  COMPACT_WGSL_FLAG_STANDARD_PBR_ONLY,
  type CompiledKernelSurfacePlan,
  expandPersistedWgslBundle,
  type PersistedWgslSurfaceBundle,
} from './wgsl-surface-primitives.js';

export type CustomShaderRegisterOptions = NonNullable<
  Parameters<KernelSceneSource['registerCustomShader']>[2]
>;

export interface CustomShaderRegistrationTarget {
  registerCustomShader(
    key: string,
    wgsl: string,
    options?: CustomShaderRegisterOptions,
  ): { readonly ok: boolean };
}

const BUILTIN_ENV_NODE_CTORS = new Set([
  'NodeMaterial',
  'MeshStandardNodeMaterial',
  'MeshPhysicalNodeMaterial',
  'MeshLambertNodeMaterial',
  'MeshPhongNodeMaterial',
  'MeshBasicNodeMaterial',
  'MeshToonNodeMaterial',
]);
const builtinSetupEnvFns = new WeakSet<object>();
const ENV_PROBE_ARG = { environmentNode: true } as const;

function materialDisablesSceneEnvironment(record: Record<string, unknown>): boolean {
  if (record.isMeshLambertMaterial === true || record.isMeshLambertNodeMaterial === true) {
    return true;
  }
  const rawFn = record.setupEnvironment;
  if (typeof rawFn !== 'function' || builtinSetupEnvFns.has(rawFn)) return false;
  let owner: object | null = record;
  while (owner !== null && owner !== Object.prototype) {
    if (Object.hasOwn(owner, 'setupEnvironment')) {
      const ctorName =
        owner === record
          ? undefined
          : (owner as { readonly constructor?: { readonly name?: string } }).constructor?.name;
      if (ctorName !== undefined && BUILTIN_ENV_NODE_CTORS.has(ctorName)) {
        builtinSetupEnvFns.add(rawFn);
        return false;
      }
      try {
        return (rawFn as (b: unknown) => unknown).call(record, ENV_PROBE_ARG) === null;
      } catch {
        return false;
      }
    }
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return false;
}

export function resolveEffectiveEnvMapIntensity(record: Record<string, unknown>): number {
  if (record.envMap != null) {
    const v = record.envMapIntensity;
    return typeof v === 'number' && Number.isFinite(v) ? v : 1.0;
  }
  const t = record.type;
  if (
    (t === 'MeshStandardMaterial' || t === 'MeshPhysicalMaterial' || t === 'MeshBasicMaterial') &&
    record.setupEnvironment === undefined
  ) {
    return 1.0;
  }
  return materialDisablesSceneEnvironment(record) ? 0.0 : 1.0;
}

function rgbMatchesSnapshot(
  color: unknown,
  fallback: number,
  snap: Float64Array,
  offset: number,
): boolean {
  if (color !== null && typeof color === 'object') {
    const rgb = color as { r?: number; g?: number; b?: number };
    if (typeof rgb.r === 'number') {
      return rgb.r === snap[offset] && rgb.g === snap[offset + 1] && rgb.b === snap[offset + 2];
    }
  }
  return (
    fallback === snap[offset] && fallback === snap[offset + 1] && fallback === snap[offset + 2]
  );
}

function doBaseMaterialHeaderSnapMatch(
  material: GenericMaterialBlendLike & {
    readonly shadowSide?: number | null;
    readonly depthFunc?: number;
    readonly alphaToCoverage?: boolean;
  },
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  return (
    material.version === snap[0] &&
    material.side === snap[1] &&
    (material.shadowSide ?? -1) === snap[2] &&
    material.blending === snap[3] &&
    material.opacity === snap[10] &&
    material.alphaTest === snap[11] &&
    (material.depthFunc ?? -1) === snap[12] &&
    material.polygonOffsetUnits === snap[13] &&
    material.polygonOffsetFactor === snap[14] &&
    packMaterialBooleanBits(material, record) === snap[15]
  );
}

function doCustomBlendFactorsMatchSnap(
  material: GenericMaterialBlendLike,
  snap: Float64Array,
): boolean {
  return (
    material.blendSrc === snap[4] &&
    material.blendDst === snap[5] &&
    material.blendEquation === snap[6] &&
    (material.blendSrcAlpha ?? -1) === snap[7] &&
    (material.blendDstAlpha ?? -1) === snap[8] &&
    (material.blendEquationAlpha ?? -1) === snap[9]
  );
}

function doStencilStateMatchSnap(material: GenericMaterialBlendLike, snap: Float64Array): boolean {
  const packedMasks =
    ((material.stencilRef ?? 0) & 0xff) |
    (((material.stencilFuncMask ?? 0xff) & 0xff) << 8) |
    (((material.stencilWriteMask ?? 0xff) & 0xff) << 16);
  return (
    packedMasks === snap[16] &&
    (material.stencilFunc ?? 0) === snap[17] &&
    (material.stencilFail ?? 0) === snap[18] &&
    (material.stencilZFail ?? 0) === snap[19] &&
    (material.stencilZPass ?? 0) === snap[20]
  );
}

function doMeshStandardOwnColorsMatch(
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  const ns = record.normalScale as { x: number; y: number } | null | undefined;
  const col = record.color as { r: number; g: number; b: number } | null | undefined;
  const em = record.emissive as { r: number; g: number; b: number } | null | undefined;
  if (!ns || !col || !em || snap[24] !== -1) return false;
  return (
    ns.x === snap[21] &&
    ns.y === snap[22] &&
    col.r === snap[25] &&
    col.g === snap[26] &&
    col.b === snap[27] &&
    em.r === snap[30] &&
    em.g === snap[31] &&
    em.b === snap[32]
  );
}

function doMeshStandardOwnScalarsMatch(
  record: Record<string, unknown>,
  envMapIntensity: number,
  snap: Float64Array,
): boolean {
  if (!doMeshStandardOwnColorsMatch(record, snap)) return false;
  return (
    record.normalMapType === snap[23] &&
    record.roughness === snap[28] &&
    record.metalness === snap[29] &&
    record.emissiveIntensity === snap[33] &&
    envMapIntensity === snap[34] &&
    record.aoMapIntensity === snap[47] &&
    record.lightMapIntensity === snap[48] &&
    record.bumpScale === snap[49] &&
    record.displacementScale === snap[50] &&
    record.displacementBias === snap[51]
  );
}

function doNormalAndDepthPackingMatchSnap(
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  const ns = record.normalScale as { x?: number; y?: number } | null | undefined;
  return (
    (ns?.x ?? 1) === snap[21] &&
    (ns?.y ?? 1) === snap[22] &&
    (record.normalMapType ?? -1) === snap[23] &&
    (record.depthPacking ?? -1) === snap[24]
  );
}

function doCoreStandardScalarsMatch(
  record: Record<string, unknown>,
  envMapIntensity: number,
  snap: Float64Array,
): boolean {
  return (
    rgbMatchesSnapshot(record.color, 1, snap, 25) &&
    (record.roughness ?? 1) === snap[28] &&
    (record.metalness ?? 0) === snap[29] &&
    rgbMatchesSnapshot(record.emissive, 0, snap, 30) &&
    (record.emissiveIntensity ?? 1) === snap[33] &&
    envMapIntensity === snap[34] &&
    (record.aoMapIntensity ?? -1) === snap[47] &&
    (record.lightMapIntensity ?? -1) === snap[48] &&
    (record.bumpScale ?? -1) === snap[49] &&
    (record.displacementScale ?? -1) === snap[50] &&
    (record.displacementBias ?? -1) === snap[51]
  );
}

function doPhysicalCoatMatchSnap(record: Record<string, unknown>, snap: Float64Array): boolean {
  const cns = record.clearcoatNormalScale as { x?: number; y?: number } | null | undefined;
  return (
    (record.clearcoat ?? 0) === snap[35] &&
    (record.clearcoatRoughness ?? 0) === snap[36] &&
    (readIridescenceMin(record) ?? 0) === snap[43] &&
    (readIridescenceMax(record) ?? 0) === snap[44] &&
    (cns?.x ?? 1) === snap[45] &&
    (cns?.y ?? 1) === snap[46]
  );
}

function doPhysicalTransMatchSnap(record: Record<string, unknown>, snap: Float64Array): boolean {
  return (
    (record.transmission ?? 0) === snap[37] &&
    (record.thickness ?? 0) === snap[38] &&
    (record.attenuationDistance ?? -1) === snap[39] &&
    rgbMatchesSnapshot(record.attenuationColor, 1, snap, 40) &&
    (record.dispersion ?? 0) === snap[75]
  );
}

function doPhysicalLobeScalarsMatchSnap(
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  return (
    (record.sheenRoughness ?? -1) === snap[52] &&
    (record.iridescenceIOR ?? -1) === snap[53] &&
    (record.anisotropyRotation ?? -1) === snap[54] &&
    (record.specularIntensity ?? -1) === snap[55] &&
    (record.ior ?? -1) === snap[56] &&
    (record.shininess ?? -1) === snap[57] &&
    (record.sheen ?? 0) === snap[58] &&
    (record.iridescence ?? 0) === snap[59] &&
    (record.anisotropy ?? 0) === snap[60] &&
    (record.diffuseTransmission ?? 0) === snap[62]
  );
}

function doPhysicalLobeColorsMatchSnap(
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  return (
    rgbMatchesSnapshot(record.sheenColor, -1, snap, 63) &&
    rgbMatchesSnapshot(record.specularColor, -1, snap, 66) &&
    rgbMatchesSnapshot(record.specular, -1, snap, 69) &&
    rgbMatchesSnapshot(record.diffuseTransmissionColor, -1, snap, 72)
  );
}

function isCoreStandardOrBasicType(typeName: unknown): boolean {
  return (
    typeName === 'MeshStandardMaterial' ||
    typeName === 'MeshStandardNodeMaterial' ||
    typeName === 'MeshBasicMaterial' ||
    typeName === 'MeshBasicNodeMaterial' ||
    typeName === 'MeshLambertMaterial' ||
    typeName === 'MeshLambertNodeMaterial' ||
    typeName === 'NodeMaterial'
  );
}

function isSimpleStandardOrBasicRecord(
  record: Record<string, unknown>,
  snap: Float64Array,
): boolean {
  if (
    snap[35] !== 0 ||
    snap[37] !== 0 ||
    snap[55] !== -1 ||
    snap[56] !== -1 ||
    !isCoreStandardOrBasicType(record.type)
  ) {
    return false;
  }
  return (
    record.clearcoat === undefined &&
    record.transmission === undefined &&
    record.specularIntensity === undefined &&
    record.sheen === undefined &&
    record.ior === undefined &&
    record.shininess === undefined
  );
}

export function doesMaterialPropertySnapshotMatchFast(
  material: GenericMaterialBlendLike & {
    readonly shadowSide?: number | null;
    readonly depthFunc?: number;
    readonly alphaToCoverage?: boolean;
  },
  record: Record<string, unknown>,
  envMapIntensity: number,
  snap: Float64Array,
): boolean {
  if (
    snap.length !== MATERIAL_PROP_SNAPSHOT_LENGTH ||
    !doBaseMaterialHeaderSnapMatch(material, record, snap) ||
    (material.blending === BLEND_CUSTOM && !doCustomBlendFactorsMatchSnap(material, snap)) ||
    (material.stencilWrite
      ? !doStencilStateMatchSnap(material, snap)
      : snap[16] !== 0 || snap[17] !== 0)
  ) {
    return false;
  }
  const matType = record.type;
  if (
    (matType === 'MeshStandardMaterial' || matType === 'MeshStandardNodeMaterial') &&
    isSimpleStandardOrBasicRecord(record, snap)
  ) {
    return doMeshStandardOwnScalarsMatch(record, envMapIntensity, snap);
  }
  if (
    !doNormalAndDepthPackingMatchSnap(record, snap) ||
    !doCoreStandardScalarsMatch(record, envMapIntensity, snap)
  ) {
    return false;
  }
  if (isSimpleStandardOrBasicRecord(record, snap)) return true;
  return (
    doPhysicalCoatMatchSnap(record, snap) &&
    doPhysicalTransMatchSnap(record, snap) &&
    doPhysicalLobeScalarsMatchSnap(record, snap) &&
    doPhysicalLobeColorsMatchSnap(record, snap)
  );
}

function hasNoPhysicalOrSpecialTextures(record: Record<string, unknown>): boolean {
  const noCoatOrSheen =
    record.clearcoatMap == null &&
    record.clearcoatRoughnessMap == null &&
    record.clearcoatNormalMap == null &&
    record.sheenColorMap == null &&
    record.sheenRoughnessMap == null &&
    record.specularIntensityMap == null &&
    record.specularColorMap == null;
  if (!noCoatOrSheen) return false;
  return (
    record.iridescenceMap == null &&
    record.iridescenceThicknessMap == null &&
    record.anisotropyMap == null &&
    record.transmissionMap == null &&
    record.thicknessMap == null &&
    record.specularMap == null &&
    record.gradientMap == null &&
    record.matcap == null
  );
}

function isCoreOnlyTextureSlotMaterial(record: Record<string, unknown>, prevMask: number): boolean {
  if ((prevMask & ~0x3ff) !== 0) return false;
  const t = record.type;
  if (
    isCoreStandardOrBasicType(t) &&
    record.clearcoatMap === undefined &&
    record.specularIntensityMap === undefined &&
    record.transmissionMap === undefined &&
    record.sheenColorMap === undefined
  ) {
    return true;
  }
  return (
    (t === 'MeshPhysicalMaterial' || t === 'MeshPhysicalNodeMaterial') &&
    hasNoPhysicalOrSpecialTextures(record)
  );
}

export function isZeroStandardTextureRecord(record: Record<string, unknown>): boolean {
  if (!isCoreOnlyTextureSlotMaterial(record, 0)) return false;
  const noMain =
    record.map == null &&
    record.normalMap == null &&
    record.roughnessMap == null &&
    record.metalnessMap == null &&
    record.emissiveMap == null;
  if (!noMain) return false;
  return (
    record.aoMap == null &&
    record.alphaMap == null &&
    record.bumpMap == null &&
    record.displacementMap == null &&
    record.lightMap == null
  );
}

export function computeFastStandardTextureSlotMask(
  record: Record<string, unknown>,
  prevMask: number,
): number {
  if (!isCoreOnlyTextureSlotMaterial(record, prevMask)) {
    return computeStandardTextureSlotMask(record);
  }
  return (
    (record.roughnessMap ? 1 : 0) |
    (record.metalnessMap ? 2 : 0) |
    (record.map ? 4 : 0) |
    (record.normalMap ? 8 : 0) |
    (record.emissiveMap ? 16 : 0) |
    (record.aoMap ? 32 : 0) |
    (record.alphaMap ? 64 : 0) |
    (record.bumpMap ? 128 : 0) |
    (record.displacementMap ? 256 : 0) |
    (record.lightMap ? 512 : 0)
  );
}

export function readImageSourceDimensions(image: Record<string, unknown> | null | undefined): {
  readonly width: number;
  readonly height: number;
} {
  return {
    width: Math.floor(Number(image?.naturalWidth ?? image?.videoWidth ?? image?.width ?? 0)),
    height: Math.floor(Number(image?.naturalHeight ?? image?.videoHeight ?? image?.height ?? 0)),
  };
}

export function computeTextureMipCount2D(
  width: number,
  height: number,
  generateMipmaps = true,
): number {
  return generateMipmaps && (width > 1 || height > 1)
    ? Math.floor(Math.log2(Math.max(1, width, height))) + 1
    : 1;
}

export function ensureRegisteredCustomShader(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  key: string,
  wgsl: string,
  options: LooseProps<CustomShaderRegisterOptions>,
): string | undefined {
  if (registeredKeys.has(key)) return key;
  const cleaned = stripUndefinedProps<CustomShaderRegisterOptions>({ ...options, label: key });
  if (target?.registerCustomShader(key, wgsl, cleaned).ok) {
    registeredKeys.add(key);
    return key;
  }
  return undefined;
}

const STANDARD_SHADOW_ALPHA_CUTOUT_WGSL = `  let sh_alpha_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);
  let sh_alpha_ch = (mat_flags >> 16u) & 3u;
  let sh_ind_a = select(select(sh_alpha_raw.r, sh_alpha_raw.g, sh_alpha_ch == 1u), select(sh_alpha_raw.b, sh_alpha_raw.a, sh_alpha_ch == 3u), sh_alpha_ch >= 2u);
  alpha = select(tex.a, tex.a * sh_ind_a, (mat_flags & 32768u) != 0u);
  alpha_cutoff = u_mat.pbr_params.z;`;

export function ensureShadowCullCustomShader(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  cullMode: FaceCullMode,
  skinned: boolean,
  alphaCutout = false,
): string | undefined {
  const prefix = alphaCutout ? 'three-mat-shadow-cull-alpha' : 'three-mat-shadow-cull';
  const key = skinned ? `${prefix}-skinned-${cullMode}` : `${prefix}-${cullMode}`;
  if (registeredKeys.has(key)) return key;
  return ensureRegisteredCustomShader(
    target,
    registeredKeys,
    key,
    buildKernel4BglCustomShadowWgsl({
      skinned,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
      ...(alphaCutout ? { alphaTest: true, fsShadowWgsl: STANDARD_SHADOW_ALPHA_CUTOUT_WGSL } : {}),
    }),
    {
      skinned,
      cullMode,
      colorFormats: [],
      vertexEntryPoint: 'vs_shadow',
      ...(alphaCutout ? { fragmentEntryPoint: 'fs_shadow' } : {}),
      depthStencil: SHADOW_DEPTH_STENCIL_DESC,
    },
  );
}

function registerCompiledShadowShader<TTex>(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  plan: CompiledKernelSurfacePlan<TTex>,
  skinned: boolean,
  shadowCull: FaceCullMode,
): string | undefined {
  const shKey = `${plan.shaderKey}:sh:${skinned ? 's' : 'r'}:${shadowCull}`;
  if (registeredKeys.has(shKey)) return shKey;
  const shadowWgsl = plan.shadowWgsl;
  if (!shadowWgsl) return undefined;
  return ensureRegisteredCustomShader(target, registeredKeys, shKey, shadowWgsl, {
    skinned,
    cullMode: shadowCull,
    colorFormats: [],
    vertexEntryPoint: 'vs_shadow',
    fragmentEntryPoint: plan.shadowHasFragment ? 'fs_shadow' : undefined,
    depthStencil: SHADOW_DEPTH_STENCIL_DESC,
    customMaterialLayout: plan.customMaterialLayout,
  });
}

function registerCompiledGBufferShader<TTex>(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  plan: CompiledKernelSurfacePlan<TTex>,
  cullMode: FaceCullMode,
  stencil: ResolvedMaterialStencil,
): string | undefined {
  const gbufKey = `${plan.shaderKey}:gbuf:${cullMode}`;
  if (registeredKeys.has(gbufKey)) return gbufKey;
  const gbufWgsl = plan.gbufferWgsl;
  if (!gbufWgsl) return undefined;
  return ensureRegisteredCustomShader(target, registeredKeys, gbufKey, gbufWgsl, {
    skinned: false,
    cullMode,
    colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm'],
    depthStencil: stencil.depthStencil,
    customMaterialLayout: plan.customMaterialLayout,
  });
}

export function registerCompiledSurfaceShaders<TTex>(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  plan: CompiledKernelSurfacePlan<TTex>,
  skinned: boolean,
  cullMode: FaceCullMode,
  shadowCull: FaceCullMode,
  blend: ResolvedMaterialBlend,
  stencil: ResolvedMaterialStencil,
  alphaToCoverage: boolean,
  colorWrite = true,
  registerGBuffer = false,
): {
  readonly customShaderKey: string | undefined;
  readonly customStandardPbrOnly?: true;
  readonly customShadowShaderKey: string | undefined;
  readonly customGBufferShaderKey: string | undefined;
} {
  const tag = `${skinned ? 's' : 'r'}:${cullMode}:${blend.blendKey}:${stencil.stencilKey}:${alphaToCoverage ? 1 : 0}:${colorWrite ? 1 : 0}`;
  const surfKey = `${plan.shaderKey}:surf:${tag}`;
  const customShaderKey = registeredKeys.has(surfKey)
    ? surfKey
    : ensureRegisteredCustomShader(
        target,
        registeredKeys,
        surfKey,
        skinned ? plan.skinnedSurfaceWgsl : plan.surfaceWgsl,
        {
          skinned,
          cullMode,
          blendState: blend.blendState,
          depthStencil: stencil.depthStencil,
          alphaToCoverage: alphaToCoverage || undefined,
          colorWrite: colorWrite ? undefined : false,
          customMaterialLayout: plan.customMaterialLayout,
        },
      );
  const customShadowShaderKey = registerCompiledShadowShader(
    target,
    registeredKeys,
    plan,
    skinned,
    shadowCull,
  );
  const customGBufferShaderKey =
    registerGBuffer && !skinned
      ? registerCompiledGBufferShader(target, registeredKeys, plan, cullMode, stencil)
      : undefined;
  // The same persisted recipe selects the shader's MaterialUniform layout on cold and hydrated draws.
  const standardOnly = ((plan.compact?.flags ?? 0) & COMPACT_WGSL_FLAG_STANDARD_PBR_ONLY) !== 0;
  return {
    customShaderKey,
    customShadowShaderKey,
    customGBufferShaderKey,
    ...(standardOnly && customShaderKey !== undefined ? { customStandardPbrOnly: true } : {}),
  };
}

const PREWARM_OPAQUE_BLEND: ResolvedMaterialBlend = { blendKey: 'opaque', usesBlending: false };
const PREWARM_NORMAL_BLEND: ResolvedMaterialBlend = { blendKey: 'normal', usesBlending: true };
const PREWARM_NORMAL_OPAQUE_A_BLEND: ResolvedMaterialBlend = {
  usesBlending: true,
  blendKey: 'normal:opaque-a',
  blendState: {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
  },
};
const PREWARM_NONE_STENCIL: ResolvedMaterialStencil = {
  stencilWrite: false,
  stencilRef: 0,
  stencilKey: 'none',
  depthStencil: undefined,
};
const PREWARM_CULL_MODES: readonly FaceCullMode[] = ['back', 'none', 'front'];

export function isPersistedBundleTransparent(bundle: PersistedWgslSurfaceBundle): boolean {
  return bundle.compact
    ? (bundle.compact.flags & COMPACT_WGSL_FLAG_NO_TRANSPARENT_AERIAL) === 0
    : false;
}

export function prewarmPersistedSurfaceBundle(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  rawBundle: PersistedWgslSurfaceBundle,
  _preserveOpaqueAlpha = false,
  registerGBuffer = false,
): number {
  if (!target || !rawBundle.shaderKey) return 0;
  const plan = expandPersistedWgslBundle(rawBundle) as CompiledKernelSurfacePlan;
  const isTransparent = isPersistedBundleTransparent(plan);
  const blends = isTransparent
    ? [PREWARM_NORMAL_OPAQUE_A_BLEND, PREWARM_NORMAL_BLEND]
    : [PREWARM_OPAQUE_BLEND];
  let count = 0;
  for (const blend of blends) {
    for (const cullMode of PREWARM_CULL_MODES) {
      const before = registeredKeys.size;
      registerCompiledSurfaceShaders(
        target,
        registeredKeys,
        plan,
        false,
        cullMode,
        cullMode,
        blend,
        PREWARM_NONE_STENCIL,
        false,
        true,
        registerGBuffer && !isTransparent,
      );
      count += registeredKeys.size - before;
    }
  }
  return count;
}

function resolveStandardPipelineCustomShaderKey(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  flags: ClassifiedMaterialSurface,
  skinned: boolean,
  blend: ResolvedMaterialBlend,
  stencil: ResolvedMaterialStencil,
  alphaToCoverage: boolean,
  preferWaveESynthesis: boolean,
): string | undefined {
  const hasPipeState =
    blend.blendState !== undefined || !flags.colorWrite || stencil.depthStencil !== undefined;
  if (!flags.isNorm && (preferWaveESynthesis || !hasPipeState)) return undefined;
  const modelTag = flags.isNorm ? 'n' : flags.unlit ? 'u' : 'p';
  const shaderKey = `three-mat-pipe:${skinned ? 's' : 'r'}:${modelTag}:${flags.cullMode}:${blend.blendKey}:${alphaToCoverage ? 1 : 0}:${flags.colorWrite ? 1 : 0}:${stencil.stencilKey}`;
  if (registeredKeys.has(shaderKey)) return shaderKey;
  return ensureRegisteredCustomShader(
    target,
    registeredKeys,
    shaderKey,
    buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count: 0,
      fsSurfaceWgsl: flags.isNorm ? NORMAL_MATERIAL_SURFACE_WGSL : '',
      ...(flags.isNorm || flags.unlit ? { unlit: true } : {}),
    }),
    {
      skinned,
      cullMode: flags.cullMode,
      blendState: blend.blendState,
      alphaToCoverage: alphaToCoverage || undefined,
      colorWrite: flags.colorWrite ? undefined : false,
      depthStencil: stencil.depthStencil,
    },
  );
}

export function resolveMaterialShaderKeys<TTex>(
  target: CustomShaderRegistrationTarget | undefined,
  registeredKeys: Set<string>,
  hasShadowSide: boolean,
  alphaToCoverage: boolean,
  flags: ClassifiedMaterialSurface,
  skinned: boolean,
  shadowCull: FaceCullMode,
  blend: ResolvedMaterialBlend,
  stencil: ResolvedMaterialStencil,
  plan?: CompiledKernelSurfacePlan<TTex>,
  options?: {
    readonly topology?: KernelPrimitiveTopology | undefined;
    readonly preferWaveESynthesis?: boolean | undefined;
    readonly registerGBuffer?: boolean | undefined;
  },
) {
  const needsShadowOverride =
    hasShadowSide ||
    shadowCull !== flags.cullMode ||
    (flags.transparent && (flags.alphaCutoff > 0 || flags.alphaHash));
  if (plan) {
    const compiled = registerCompiledSurfaceShaders(
      target,
      registeredKeys,
      plan,
      skinned,
      flags.cullMode,
      shadowCull,
      blend,
      stencil,
      alphaToCoverage,
      flags.colorWrite,
      options?.registerGBuffer === true && !flags.transparent,
    );
    if (compiled.customShadowShaderKey === undefined && needsShadowOverride) {
      return {
        ...compiled,
        customShadowShaderKey: ensureShadowCullCustomShader(
          target,
          registeredKeys,
          shadowCull,
          skinned,
          flags.alphaCutoff > 0,
        ),
      };
    }
    return compiled;
  }
  const isTriangles = (options?.topology ?? 'triangle-list') === 'triangle-list';
  const customShaderKey = isTriangles
    ? resolveStandardPipelineCustomShaderKey(
        target,
        registeredKeys,
        flags,
        skinned,
        blend,
        stencil,
        alphaToCoverage,
        options?.preferWaveESynthesis === true,
      )
    : undefined;
  return {
    customShaderKey,
    customShadowShaderKey:
      isTriangles && needsShadowOverride
        ? ensureShadowCullCustomShader(
            target,
            registeredKeys,
            shadowCull,
            skinned,
            flags.alphaCutoff > 0,
          )
        : undefined,
    customGBufferShaderKey: undefined,
  };
}

function isIdentityUvTransform2D(m: readonly number[]): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function hasNonDefaultSamplerSpec(desc: KernelSamplerDesc): boolean {
  return (
    desc.magFilter === 'nearest' ||
    desc.minFilter === 'nearest' ||
    desc.mipmapFilter === 'nearest' ||
    (desc.addressModeU !== undefined && desc.addressModeU !== 'clamp-to-edge') ||
    (desc.addressModeV !== undefined && desc.addressModeV !== 'clamp-to-edge')
  );
}

export function recordExtendedMaterialTextureSlot(
  tex: Parameters<typeof packUvTransformMatrix>[0] &
    Parameters<typeof resolveTextureSamplerSpec>[0],
  rt: {
    readonly key: string;
    readonly gpuGeneration: number;
    readonly samplerKey: string;
    readonly flipY: boolean;
  },
  propName: string,
  slotName: ExtendedTextureSlotName,
  channel: number,
  primaryChannel: number,
  supportsSplitStreams: boolean,
  isTier0Primary: boolean,
  isExternalTargetTex: boolean,
  sigParts: string[],
  extendedMaps: Partial<Record<ExtendedTextureSlotName, KernelExtendedTextureSlotInput>>,
): void {
  const effectiveChannel = channel === primaryChannel && !supportsSplitStreams ? 0 : channel;
  const uvMatrix = packUvTransformMatrix(tex);
  const isIdentityUv = isIdentityUvTransform2D(uvMatrix);
  const shaderFlipY = rt.flipY && isExternalTargetTex;
  const samplerDesc = resolveTextureSamplerSpec(tex).desc;
  const hasCustomSampler = hasNonDefaultSamplerSpec(samplerDesc);
  const tier0Eligible = isTier0Primary && effectiveChannel === 0 && !shaderFlipY;
  sigParts.push(
    `${propName}:${rt.key}@${rt.gpuGeneration}:${rt.samplerKey}:${channel}:${shaderFlipY ? 1 : 0}:${uvMatrix.join(',')}`,
  );
  if (
    !tier0Eligible &&
    (effectiveChannel > 0 || shaderFlipY || !isIdentityUv || hasCustomSampler)
  ) {
    const decomposed = decomposeUvTransformMatrix(uvMatrix);
    extendedMaps[slotName] = stripUndefinedProps<KernelExtendedTextureSlotInput>({
      textureKey: rt.key,
      samplerKey: rt.samplerKey,
      sampler: samplerDesc,
      uvChannel: effectiveChannel,
      offset: decomposed.offset,
      scale: decomposed.scale,
      rotation: decomposed.rotation,
      flipY: shaderFlipY ? true : undefined,
    });
  }
}

export interface LocalClippingSpec {
  readonly planes: readonly (readonly [number, number, number, number])[];
  readonly intersection?: boolean | undefined;
  readonly clipShadows?: boolean | undefined;
}

export interface MaterialFinalizeAttachments {
  readonly texKeyProps?: Record<string, KernelResourceKey> | undefined;
  readonly extendedMaps?:
    | Partial<Record<ExtendedTextureSlotName, KernelExtendedTextureSlotInput>>
    | undefined;
  readonly primaryUvMatrix?: readonly [number, number, number, number, number, number] | undefined;
  readonly primarySamplerKey?: string | undefined;
  readonly flipYBaseColor?: boolean | undefined;
  readonly shadowCullMode?: FaceCullMode | undefined;
  readonly hasCompiledSurfacePlan?: boolean | undefined;
  readonly customShaders: {
    readonly customShaderKey: string | undefined;
    readonly customStandardPbrOnly?: true;
    readonly customShadowShaderKey: string | undefined;
    readonly customGBufferShaderKey: string | undefined;
  };
  readonly extraParams?: Float32Array | undefined;
  readonly stencil: ResolvedMaterialStencil;
  readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  readonly localClipping?: LocalClippingSpec | undefined;
}

export function buildCompleteStandardMaterialInput(
  key: string,
  material: GenericMaterialBlendLike & { readonly name?: string },
  record: Record<string, unknown>,
  flags: ClassifiedMaterialSurface,
  skinned: boolean,
  mirrored: boolean,
  topology: KernelPrimitiveTopology,
  blend: ResolvedMaterialBlend,
  depthCompare: GPUCompareFunction,
  envMapIntensity: number,
  missingNormals: boolean,
  attachments: MaterialFinalizeAttachments,
): KernelStandardMaterialInput {
  const base = buildBaseStandardMaterialInput(
    key,
    material,
    record,
    flags,
    skinned,
    mirrored,
    topology,
    blend,
    depthCompare,
    envMapIntensity,
    missingNormals,
  );
  const extMaps = attachments.extendedMaps;
  Object.assign(base, attachments.texKeyProps, attachments.customShaders, {
    samplerKey: attachments.primarySamplerKey,
    flipYBaseColor: attachments.flipYBaseColor || undefined,
    uvTransform: attachments.primaryUvMatrix,
    shadowCullMode: attachments.shadowCullMode,
    shadowAlphaMode: attachments.hasCompiledSurfacePlan
      ? undefined
      : flags.alphaCutoff > 0
        ? 'texture'
        : 'opaque',
    blendState: blend.blendState,
    colorWrite: flags.colorWrite ? undefined : false,
    depthStencil: attachments.stencil.depthStencil,
    extraParams: attachments.extraParams,
    stencilRef: attachments.stencil.stencilWrite ? attachments.stencil.stencilRef : undefined,
    extendedMaps: extMaps && Object.keys(extMaps).length > 0 ? extMaps : undefined,
    customBindings: attachments.customBindings?.length ? attachments.customBindings : undefined,
    clippingPlanes: attachments.localClipping?.planes,
    clippingIntersection: attachments.localClipping?.intersection || undefined,
    clipShadows: attachments.localClipping?.clipShadows || undefined,
  });
  applyStandardMaterialScalars(record, flags.hasTrans, flags.rawTrans, base);
  return stripUndefinedProps<KernelStandardMaterialInput>(
    base as unknown as LooseProps<KernelStandardMaterialInput>,
  );
}

export interface WgslCustomAttrSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly inlineAttribute?: object | undefined;
}

export interface WgslCustomAttrBinding {
  readonly group1Binding: number;
  readonly slots: readonly WgslCustomAttrSlot[];
}

interface CustomAttrArrayView {
  readonly arr: ArrayLike<number>;
  readonly count: number;
  readonly stride: number;
  readonly offset: number;
  readonly itemSize: number;
  readonly invDenom: number;
  readonly signedClamp: boolean;
  readonly isFloat16: boolean;
  readonly version: number;
}

let cachedHalfToFloatLut: Float32Array | undefined;

function getHalfToFloatLut(): Float32Array {
  if (cachedHalfToFloatLut) return cachedHalfToFloatLut;
  const lut = new Float32Array(65536);
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  for (let h = 0; h < 65536; h++) {
    const sign = (h & 0x8000) << 16;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x03ff;
    if (exp === 0) {
      if (mant === 0) u32[0] = sign;
      else {
        let m = mant;
        let e = -14;
        while ((m & 0x0400) === 0) {
          m <<= 1;
          e -= 1;
        }
        u32[0] = sign | ((e + 127) << 23) | ((m & 0x03ff) << 13);
      }
    } else if (exp === 31) {
      u32[0] = sign | 0x7f800000 | (mant << 13);
    } else {
      u32[0] = sign | ((exp - 15 + 127) << 23) | (mant << 13);
    }
    lut[h] = f32[0] ?? 0;
  }
  cachedHalfToFloatLut = lut;
  return lut;
}

function resolveNormScale(
  rawArr: unknown,
  normalized: boolean,
): { invDenom: number; signedClamp: boolean } {
  if (!normalized) return { invDenom: 1, signedClamp: false };
  if (rawArr instanceof Uint8Array || rawArr instanceof Uint8ClampedArray)
    return { invDenom: 1 / 255, signedClamp: false };
  if (rawArr instanceof Int8Array) return { invDenom: 1 / 127, signedClamp: true };
  if (rawArr instanceof Uint16Array) return { invDenom: 1 / 65535, signedClamp: false };
  if (rawArr instanceof Int16Array) return { invDenom: 1 / 32767, signedClamp: true };
  if (rawArr instanceof Uint32Array) return { invDenom: 1 / 4294967295, signedClamp: false };
  if (rawArr instanceof Int32Array) return { invDenom: 1 / 2147483647, signedClamp: true };
  return { invDenom: 1, signedClamp: false };
}

function resolveCustomAttrSource(
  geometry: GenericGeometryLike | undefined,
  slot: WgslCustomAttrSlot,
): Record<string, unknown> | undefined {
  const fromGeo =
    geometry?.getAttribute?.(slot.name) ??
    (geometry as { attributes?: Record<string, unknown> } | undefined)?.attributes?.[slot.name];
  if (fromGeo && typeof fromGeo === 'object') return fromGeo as unknown as Record<string, unknown>;
  if (slot.inlineAttribute && typeof slot.inlineAttribute === 'object') {
    return slot.inlineAttribute as Record<string, unknown>;
  }
  return undefined;
}

function readCustomAttrVersion(raw: Record<string, unknown> | undefined): number {
  if (!raw) return -1;
  if (raw.isInterleavedBufferAttribute === true) {
    const data = raw.data as { version?: number } | undefined;
    return data?.version ?? 0;
  }
  return typeof raw.version === 'number' ? raw.version : 0;
}

export function computeCustomAttrsVersions(
  geometry: GenericGeometryLike | undefined,
  slots: readonly WgslCustomAttrSlot[],
  outVersions: number[],
): boolean {
  let changed = outVersions.length !== slots.length;
  outVersions.length = slots.length;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const ver = slot ? readCustomAttrVersion(resolveCustomAttrSource(geometry, slot)) : -1;
    if (outVersions[i] !== ver) {
      outVersions[i] = ver;
      changed = true;
    }
  }
  return changed;
}

function inspectCustomAttrView(
  raw: Record<string, unknown> | undefined,
): CustomAttrArrayView | undefined {
  if (!raw) return undefined;
  const isInterleaved = raw.isInterleavedBufferAttribute === true;
  const dataObj = isInterleaved ? (raw.data as Record<string, unknown> | undefined) : undefined;
  const rawArr = (isInterleaved ? dataObj?.array : raw.array) as ArrayLike<number> | undefined;
  if (!rawArr || typeof rawArr.length !== 'number') return undefined;
  const itemSize = Math.max(1, Number(raw.itemSize ?? 1) | 0);
  const stride = isInterleaved
    ? Math.max(itemSize, Number(dataObj?.stride ?? itemSize) | 0)
    : itemSize;
  const offset = isInterleaved ? Math.max(0, Number(raw.offset ?? 0) | 0) : 0;
  const count = Math.max(0, Number(raw.count ?? Math.floor(rawArr.length / stride)) | 0);
  const isFloat16 = raw.isFloat16BufferAttribute === true && rawArr instanceof Uint16Array;
  const { invDenom, signedClamp } = isFloat16
    ? { invDenom: 1, signedClamp: false }
    : resolveNormScale(rawArr, raw.normalized === true);
  return {
    arr: rawArr,
    count,
    stride,
    offset,
    itemSize,
    invDenom,
    signedClamp,
    isFloat16,
    version: readCustomAttrVersion(raw),
  };
}

function readCustomLaneValue(
  view: CustomAttrArrayView,
  index: number,
  lut: Float32Array | undefined,
): number {
  const rawVal = Number(view.arr[index] ?? 0);
  if (view.isFloat16 && lut) return lut[rawVal & 0xffff] ?? 0;
  const scaled = rawVal * view.invDenom;
  return view.signedClamp && scaled < -1 ? -1 : scaled;
}

export function packCustomAttrsToFloat32(
  geometry: GenericGeometryLike | undefined,
  slots: readonly WgslCustomAttrSlot[],
  scratch?: Float32Array<ArrayBuffer>,
): { readonly data: Float32Array<ArrayBuffer>; readonly floatCount: number } {
  const slotCount = slots.length;
  if (slotCount === 0) return { data: scratch ?? new Float32Array(4), floatCount: 4 };
  const views: (CustomAttrArrayView | undefined)[] = new Array(slotCount);
  let elemCount = 0;
  for (let s = 0; s < slotCount; s++) {
    const slot = slots[s];
    const view = slot ? inspectCustomAttrView(resolveCustomAttrSource(geometry, slot)) : undefined;
    views[s] = view;
    if (view && view.count > elemCount) elemCount = view.count;
  }
  const totalVec4 = Math.max(1, elemCount * slotCount);
  const floatCount = totalVec4 * 4;
  const out = scratch && scratch.length >= floatCount ? scratch : new Float32Array(floatCount);
  out.fill(0, 0, floatCount);
  if (elemCount === 0) return { data: out, floatCount };
  const dstStep = slotCount * 4;
  for (let s = 0; s < slotCount; s++) {
    const view = views[s];
    if (!view || view.count <= 0) continue;
    const lut = view.isFloat16 ? getHalfToFloatLut() : undefined;
    const limit = Math.min(elemCount, view.count);
    for (
      let i = 0, dst = s * 4, src = view.offset;
      i < limit;
      i++, dst += dstStep, src += view.stride
    ) {
      out[dst] = readCustomLaneValue(view, src, lut);
      out[dst + 1] = view.itemSize >= 2 ? readCustomLaneValue(view, src + 1, lut) : 0;
      out[dst + 2] = view.itemSize >= 3 ? readCustomLaneValue(view, src + 2, lut) : 0;
      out[dst + 3] = view.itemSize >= 4 ? readCustomLaneValue(view, src + 3, lut) : 0;
    }
  }
  return { data: out, floatCount };
}
