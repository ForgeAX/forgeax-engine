// Single-pass zero-intermediate-allocation dense Float32Array static vertex packer and general
// vertex-channel packing fallback for packGeometryStreams.

import type { KernelPrimitiveTopology } from '@forgeax/engine-shader/kernel-frame';
import {
  packKernelMeshChannels,
  packKernelSkinnedMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import {
  extractAttributeChannel,
  extractLinearVertexColors,
  type GenericGeometryLike,
  type GenericVertexAttributeLike,
  type PackGeometryStreamsOptions,
  readAttributeVersion,
} from './asset-primitives.js';

export interface PackedBaseGeometryVertices {
  readonly vertices: Float32Array;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
  readonly colors?: Float32Array | undefined;
}

function getDenseFloat32Array(
  attr: GenericVertexAttributeLike | undefined,
  minItemSize: number,
  vertexCount: number,
  requireExactThreeFloatLength = false,
): Float32Array | undefined {
  if (
    !attr ||
    attr.isInterleavedBufferAttribute ||
    attr.normalized ||
    attr.itemSize < minItemSize ||
    !(attr.array instanceof Float32Array)
  ) {
    return undefined;
  }
  const expected = vertexCount * attr.itemSize;
  if (requireExactThreeFloatLength && attr.itemSize === 3) {
    return attr.array.length === expected ? attr.array : undefined;
  }
  return attr.array.length >= expected ? attr.array : undefined;
}

function writeDenseFallbackTangent(
  out: Float32Array,
  base: number,
  nx: number,
  ny: number,
  nz: number,
  hasNormals: boolean,
): void {
  let tx = 1;
  let tz = 0;
  if (hasNormals && Math.abs(ny) < 0.99) {
    const squared = nz * nz + nx * nx;
    const len = Number.isFinite(squared) ? Math.sqrt(squared) : Math.hypot(nz, -nx);
    if (len > 1e-6) {
      tx = nz / len;
      tz = -nx / len;
    }
  }
  out[base + 8] = tx;
  out[base + 9] = 0;
  out[base + 10] = tz;
  out[base + 11] = 0;
}

function packDensePosNormUv(
  out: Float32Array,
  vertexCount: number,
  posArr: Float32Array,
  normArr: Float32Array,
  uvArr: Float32Array,
): PackedBaseGeometryVertices {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0, base = 0, i3 = 0, i2 = 0; i < vertexCount; i++, base += 12, i3 += 3, i2 += 2) {
    const px = posArr[i3] as number;
    const py = posArr[i3 + 1] as number;
    const pz = posArr[i3 + 2] as number;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;
    const nx = normArr[i3] as number;
    const ny = normArr[i3 + 1] as number;
    const nz = normArr[i3 + 2] as number;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    out[base + 3] = nx;
    out[base + 4] = ny;
    out[base + 5] = nz;
    out[base + 6] = uvArr[i2] as number;
    out[base + 7] = uvArr[i2 + 1] as number;
    writeDenseFallbackTangent(out, base, nx, ny, nz, true);
  }
  return { vertices: out, boundsMin: [minX, minY, minZ], boundsMax: [maxX, maxY, maxZ] };
}

function packDensePosNormUvTan4(
  out: Float32Array,
  vertexCount: number,
  posArr: Float32Array,
  normArr: Float32Array,
  uvArr: Float32Array,
  tanArr: Float32Array,
): PackedBaseGeometryVertices {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (
    let i = 0, base = 0, i3 = 0, i2 = 0, i4 = 0;
    i < vertexCount;
    i++, base += 12, i3 += 3, i2 += 2, i4 += 4
  ) {
    const px = posArr[i3] as number;
    const py = posArr[i3 + 1] as number;
    const pz = posArr[i3 + 2] as number;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    out[base + 3] = normArr[i3] as number;
    out[base + 4] = normArr[i3 + 1] as number;
    out[base + 5] = normArr[i3 + 2] as number;
    out[base + 6] = uvArr[i2] as number;
    out[base + 7] = uvArr[i2 + 1] as number;
    out[base + 8] = tanArr[i4] as number;
    out[base + 9] = tanArr[i4 + 1] as number;
    out[base + 10] = tanArr[i4 + 2] as number;
    out[base + 11] = tanArr[i4 + 3] as number;
  }
  return { vertices: out, boundsMin: [minX, minY, minZ], boundsMax: [maxX, maxY, maxZ] };
}

function packDenseStaticGeneral(
  out: Float32Array,
  vertexCount: number,
  posArr: Float32Array,
  posStride: number,
  normArr: Float32Array | undefined,
  normStride: number,
  uvArr: Float32Array | undefined,
  uvStride: number,
  tanArr: Float32Array | undefined,
  tanStride: number,
): PackedBaseGeometryVertices {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  const hasNormals = normArr !== undefined;
  for (let i = 0, base = 0; i < vertexCount; i++, base += 12) {
    const pOff = i * posStride;
    const px = posArr[pOff] as number;
    const py = posArr[pOff + 1] as number;
    const pz = posArr[pOff + 2] as number;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;
    const nOff = i * normStride;
    const nx = normArr ? (normArr[nOff] as number) : 0;
    const ny = normArr ? (normArr[nOff + 1] as number) : 1;
    const nz = normArr ? (normArr[nOff + 2] as number) : 0;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    out[base + 3] = nx;
    out[base + 4] = ny;
    out[base + 5] = nz;
    if (uvArr) {
      const uOff = i * uvStride;
      out[base + 6] = uvArr[uOff] as number;
      out[base + 7] = uvArr[uOff + 1] as number;
    }
    if (tanArr) {
      const tOff = i * tanStride;
      out[base + 8] = tanArr[tOff] as number;
      out[base + 9] = tanArr[tOff + 1] as number;
      out[base + 10] = tanArr[tOff + 2] as number;
      out[base + 11] = tanStride === 4 ? (tanArr[tOff + 3] as number) : 1;
    } else {
      writeDenseFallbackTangent(out, base, nx, ny, nz, hasNormals);
    }
  }
  return { vertices: out, boundsMin: [minX, minY, minZ], boundsMax: [maxX, maxY, maxZ] };
}

function isEligibleForDenseStaticPacking(
  geometry: GenericGeometryLike,
  options: PackGeometryStreamsOptions,
): boolean {
  if (options.skinned === true || options.wireframe === true) return false;
  if (geometry.getAttribute('color') !== undefined) return false;
  return !options.morphInfluences?.some((w) => (w ?? 0) !== 0);
}

function resolveOptionalDenseAttr(
  attr: GenericVertexAttributeLike | undefined,
  minItems: number,
  vertexCount: number,
): { arr: Float32Array | undefined; size: number } | null {
  if (!attr) return { arr: undefined, size: 0 };
  const arr = getDenseFloat32Array(attr, minItems, vertexCount);
  return arr ? { arr, size: attr.itemSize } : null;
}

function resolveOptionalDenseTangent(
  tanAttr: GenericVertexAttributeLike | undefined,
  vertexCount: number,
): { arr: Float32Array | undefined; size: number } | null {
  if (!tanAttr) return { arr: undefined, size: 0 };
  if (tanAttr.itemSize !== 3 && tanAttr.itemSize !== 4) return null;
  const arr = getDenseFloat32Array(tanAttr, tanAttr.itemSize, vertexCount);
  return arr ? { arr, size: tanAttr.itemSize } : null;
}

export function tryPackDenseStaticVertices(
  geometry: GenericGeometryLike,
  positionAttr: GenericVertexAttributeLike,
  vertexCount: number,
  options: PackGeometryStreamsOptions,
): PackedBaseGeometryVertices | undefined {
  if (!isEligibleForDenseStaticPacking(geometry, options)) return undefined;
  const posArr = getDenseFloat32Array(positionAttr, 3, vertexCount, true);
  if (!posArr) return undefined;
  const norm = resolveOptionalDenseAttr(geometry.getAttribute('normal'), 3, vertexCount);
  const uvName = (options.uvChannel ?? 0) > 0 ? `uv${options.uvChannel}` : 'uv';
  const uv = resolveOptionalDenseAttr(geometry.getAttribute(uvName), 2, vertexCount);
  const tan = resolveOptionalDenseTangent(geometry.getAttribute('tangent'), vertexCount);
  if (!norm || !uv || !tan) return undefined;
  const out = new Float32Array(vertexCount * 12);
  if (positionAttr.itemSize === 3 && norm.size === 3 && norm.arr && uv.size === 2 && uv.arr) {
    if (tan.size === 0) return packDensePosNormUv(out, vertexCount, posArr, norm.arr, uv.arr);
    if (tan.size === 4 && tan.arr) {
      return packDensePosNormUvTan4(out, vertexCount, posArr, norm.arr, uv.arr, tan.arr);
    }
  }
  return packDenseStaticGeneral(
    out,
    vertexCount,
    posArr,
    positionAttr.itemSize,
    norm.arr,
    norm.size,
    uv.arr,
    uv.size,
    tan.arr,
    tan.size,
  );
}

function encodeInterleavedVertexColors(
  vertices: Float32Array,
  vertexCount: number,
  stride: number,
  isTriangleTopology: boolean,
  hasTangent: boolean,
  hasColorAlpha: boolean,
  colors: Float32Array | undefined,
): void {
  if (!colors) {
    if (!hasTangent) {
      for (let i = 0; i < vertexCount; i++) vertices[i * stride + 11] = 0;
    }
    return;
  }
  const colorDestOffset = isTriangleTopology ? 8 : 3;
  for (let i = 0; i < vertexCount; i++) {
    const srcBase = i * 4;
    const dstBase = i * stride;
    vertices[dstBase + colorDestOffset] = colors[srcBase] ?? 1;
    vertices[dstBase + colorDestOffset + 1] = colors[srcBase + 1] ?? 1;
    vertices[dstBase + colorDestOffset + 2] = colors[srcBase + 2] ?? 1;
    const alpha = colors[srcBase + 3] ?? 1;
    if (!isTriangleTopology) vertices[dstBase + 8] = alpha;
    vertices[dstBase + 11] = !isTriangleTopology
      ? -1
      : hasColorAlpha
        ? 3 + Math.max(0, Math.min(1, alpha))
        : 2;
  }
}

function preserveRawSkinWeights(
  vertices: Float32Array,
  rawSkinWeights: Float32Array | undefined,
  vertexCount: number,
): void {
  if (!rawSkinWeights) return;
  for (let i = 0; i < vertexCount; i++) {
    const dst = i * 20 + 16;
    const src = i * 4;
    vertices[dst] = rawSkinWeights[src] ?? 0;
    vertices[dst + 1] = rawSkinWeights[src + 1] ?? 0;
    vertices[dst + 2] = rawSkinWeights[src + 2] ?? 0;
    vertices[dst + 3] = rawSkinWeights[src + 3] ?? 0;
  }
}

export function packGeneralGeometryVertices(
  geometry: GenericGeometryLike,
  positionAttr: GenericVertexAttributeLike,
  vertexCount: number,
  skinned: boolean,
  topology: KernelPrimitiveTopology,
  options: PackGeometryStreamsOptions,
): PackedBaseGeometryVertices {
  const relative = geometry.morphTargetsRelative === true;
  const positions =
    extractAttributeChannel(
      positionAttr,
      vertexCount,
      3,
      geometry.morphAttributes.position,
      options.morphInfluences,
      relative,
    ) ?? new Float32Array(vertexCount * 3);
  const normals = extractAttributeChannel(
    geometry.getAttribute('normal'),
    vertexCount,
    3,
    geometry.morphAttributes.normal,
    options.morphInfluences,
    relative,
  );
  const uvName = (options.uvChannel ?? 0) > 0 ? `uv${options.uvChannel}` : 'uv';
  const uvAttr = geometry.getAttribute(uvName);
  const tangentAttr = geometry.getAttribute('tangent');
  const rawSkinWeights = skinned
    ? extractAttributeChannel(geometry.getAttribute('skinWeight'), vertexCount, 4)
    : undefined;
  const packed = skinned
    ? packKernelSkinnedMeshChannels(
        positions,
        normals,
        extractAttributeChannel(uvAttr, vertexCount, 2),
        extractAttributeChannel(tangentAttr, vertexCount, 4),
        extractAttributeChannel(geometry.getAttribute('skinIndex'), vertexCount, 4),
        rawSkinWeights,
      )
    : packKernelMeshChannels(
        positions,
        normals,
        extractAttributeChannel(uvAttr, vertexCount, 2),
        extractAttributeChannel(tangentAttr, vertexCount, 4),
      );
  if (skinned) preserveRawSkinWeights(packed.vertices, rawSkinWeights, vertexCount);
  const colorAttr = geometry.getAttribute('color');
  const colors = extractLinearVertexColors(
    colorAttr,
    vertexCount,
    geometry.morphAttributes.color,
    options.morphInfluences,
    relative,
  );
  encodeInterleavedVertexColors(
    packed.vertices,
    vertexCount,
    skinned ? 20 : 12,
    topology.startsWith('triangle'),
    tangentAttr !== undefined,
    (colorAttr?.itemSize ?? 0) >= 4,
    colors,
  );
  return {
    vertices: packed.vertices,
    boundsMin: [packed.boundsMin[0], packed.boundsMin[1], packed.boundsMin[2]],
    boundsMax: [packed.boundsMax[0], packed.boundsMax[1], packed.boundsMax[2]],
    colors,
  };
}

export interface GeometryVersionSnapshot {
  posAttr: unknown;
  posVer: number;
  normAttr: unknown;
  normVer: number;
  uvAttr: unknown;
  uvVer: number;
  uv1Attr: unknown;
  uv1Ver: number;
  uv2Attr: unknown;
  uv2Ver: number;
  uv3Attr: unknown;
  uv3Ver: number;
  tanAttr: unknown;
  tanVer: number;
  colAttr: unknown;
  colVer: number;
  idxAttr: unknown;
  idxVer: number;
  skinIdxAttr: unknown;
  skinIdxVer: number;
  skinWgtAttr: unknown;
  skinWgtVer: number;
  attrCount: number;
  hasSecondaryAttrs: boolean;
  hasNonInterleavedCore: boolean;
  groupCount: number;
  drawStart: number;
  drawCount: number;
}

type RawGeometrySnapshotFields = {
  readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
  readonly index?: GenericVertexAttributeLike | null;
};

function countDefinedGeometryAttrs(
  attrs: Readonly<Record<string, GenericVertexAttributeLike | undefined>> | undefined,
): number {
  if (!attrs) return -1;
  let count = 0;
  for (const key in attrs) {
    if (attrs[key] !== undefined) count += 1;
  }
  return count;
}

function isNonInterleavedCoreSet(
  pos: GenericVertexAttributeLike,
  norm: GenericVertexAttributeLike | undefined,
  uv: GenericVertexAttributeLike | undefined,
  idx: GenericVertexAttributeLike | null,
): boolean {
  return (
    !pos.isInterleavedBufferAttribute &&
    !norm?.isInterleavedBufferAttribute &&
    !uv?.isInterleavedBufferAttribute &&
    !idx?.isInterleavedBufferAttribute
  );
}

export function captureGeometryVersionSnapshot(
  geometry: {
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
    readonly groups: readonly unknown[];
    readonly drawRange: { readonly start: number; readonly count: number };
  },
  position: GenericVertexAttributeLike,
  skinned: boolean,
): GeometryVersionSnapshot {
  const raw = geometry as typeof geometry & RawGeometrySnapshotFields;
  const normAttr = geometry.getAttribute('normal');
  const uvAttr = geometry.getAttribute('uv');
  const uv1Attr = geometry.getAttribute('uv1');
  const uv2Attr = geometry.getAttribute('uv2');
  const uv3Attr = geometry.getAttribute('uv3');
  const tanAttr = geometry.getAttribute('tangent');
  const colAttr = geometry.getAttribute('color');
  const idxAttr = geometry.getIndex();
  const skinIdxAttr = skinned ? geometry.getAttribute('skinIndex') : undefined;
  const skinWgtAttr = skinned ? geometry.getAttribute('skinWeight') : undefined;
  const attrCount = countDefinedGeometryAttrs(raw.attributes);
  const coreCount = 1 + (normAttr !== undefined ? 1 : 0) + (uvAttr !== undefined ? 1 : 0);
  const hasSecondaryAttrs = Boolean(
    attrCount < 0 ||
      attrCount !== coreCount ||
      uv1Attr ||
      uv2Attr ||
      uv3Attr ||
      tanAttr ||
      colAttr ||
      skinIdxAttr ||
      skinWgtAttr,
  );
  return {
    posAttr: position,
    posVer: readAttributeVersion(position),
    normAttr,
    normVer: readAttributeVersion(normAttr),
    uvAttr,
    uvVer: readAttributeVersion(uvAttr),
    uv1Attr,
    uv1Ver: readAttributeVersion(uv1Attr),
    uv2Attr,
    uv2Ver: readAttributeVersion(uv2Attr),
    uv3Attr,
    uv3Ver: readAttributeVersion(uv3Attr),
    tanAttr,
    tanVer: readAttributeVersion(tanAttr),
    colAttr,
    colVer: readAttributeVersion(colAttr),
    idxAttr,
    idxVer: readAttributeVersion(idxAttr),
    skinIdxAttr,
    skinIdxVer: readAttributeVersion(skinIdxAttr),
    skinWgtAttr,
    skinWgtVer: readAttributeVersion(skinWgtAttr),
    attrCount,
    hasSecondaryAttrs,
    hasNonInterleavedCore: isNonInterleavedCoreSet(position, normAttr, uvAttr, idxAttr),
    groupCount: geometry.groups.length,
    drawStart: geometry.drawRange.start,
    drawCount: geometry.drawRange.count,
  };
}

function doesAttrVersionMatch(
  attr: GenericVertexAttributeLike | null | undefined,
  expectedAttr: unknown,
  expectedVer: number,
): boolean {
  return attr === expectedAttr && readAttributeVersion(attr) === expectedVer;
}

function readGeometryAttrFast(
  geometry: { getAttribute(name: string): GenericVertexAttributeLike | undefined },
  attrs: Readonly<Record<string, GenericVertexAttributeLike | undefined>> | undefined,
  name: string,
): GenericVertexAttributeLike | undefined {
  return attrs ? attrs[name] : geometry.getAttribute(name);
}

function hasAnySecondaryGeometryAttr(
  attrs: Readonly<Record<string, GenericVertexAttributeLike | undefined>>,
): boolean {
  return (
    attrs.uv1 !== undefined ||
    attrs.uv2 !== undefined ||
    attrs.uv3 !== undefined ||
    attrs.uv4 !== undefined ||
    attrs.uv5 !== undefined ||
    attrs.uv6 !== undefined ||
    attrs.uv7 !== undefined ||
    attrs.tangent !== undefined ||
    attrs.color !== undefined
  );
}

function doesSimpleCoreGeometryMatch(
  position: GenericVertexAttributeLike,
  attrs: Readonly<Record<string, GenericVertexAttributeLike | undefined>>,
  idx: GenericVertexAttributeLike | null,
  snap: GeometryVersionSnapshot,
): boolean {
  if (position !== snap.posAttr || (position.version ?? 0) !== snap.posVer) return false;
  if (idx !== snap.idxAttr || (idx !== null && (idx.version ?? 0) !== snap.idxVer)) return false;
  const norm = attrs.normal;
  if (norm !== snap.normAttr || (norm !== undefined && (norm.version ?? 0) !== snap.normVer))
    return false;
  const uv = attrs.uv;
  if (uv !== snap.uvAttr || (uv !== undefined && (uv.version ?? 0) !== snap.uvVer)) return false;
  return !hasAnySecondaryGeometryAttr(attrs);
}

function doExtraSecondaryGeometryAttrsMatch(
  geometry: { getAttribute(name: string): GenericVertexAttributeLike | undefined },
  attrs: Readonly<Record<string, GenericVertexAttributeLike | undefined>> | undefined,
  skinned: boolean,
  snap: GeometryVersionSnapshot,
): boolean {
  if (snap.attrCount >= 0 && countDefinedGeometryAttrs(attrs) !== snap.attrCount) return false;
  const secOk =
    doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'uv1'), snap.uv1Attr, snap.uv1Ver) &&
    doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'uv2'), snap.uv2Attr, snap.uv2Ver) &&
    doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'uv3'), snap.uv3Attr, snap.uv3Ver) &&
    doesAttrVersionMatch(
      readGeometryAttrFast(geometry, attrs, 'tangent'),
      snap.tanAttr,
      snap.tanVer,
    ) &&
    doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'color'), snap.colAttr, snap.colVer);
  if (!secOk || !skinned) return secOk;
  return (
    doesAttrVersionMatch(
      readGeometryAttrFast(geometry, attrs, 'skinIndex'),
      snap.skinIdxAttr,
      snap.skinIdxVer,
    ) &&
    doesAttrVersionMatch(
      readGeometryAttrFast(geometry, attrs, 'skinWeight'),
      snap.skinWgtAttr,
      snap.skinWgtVer,
    )
  );
}

function doSecondaryGeometryAttrsMatch(
  geometry: {
    readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
    readonly index?: GenericVertexAttributeLike | null;
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
  },
  skinned: boolean,
  snap: GeometryVersionSnapshot,
): boolean {
  const attrs = geometry.attributes;
  const idxAttr = geometry.index !== undefined ? geometry.index : geometry.getIndex();
  if (
    !doesAttrVersionMatch(idxAttr, snap.idxAttr, snap.idxVer) ||
    !doesAttrVersionMatch(
      readGeometryAttrFast(geometry, attrs, 'normal'),
      snap.normAttr,
      snap.normVer,
    ) ||
    !doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'uv'), snap.uvAttr, snap.uvVer)
  ) {
    return false;
  }
  return doExtraSecondaryGeometryAttrsMatch(geometry, attrs, skinned, snap);
}

export function doVertexOnlyGeometryAttrsMatch(
  geometry: {
    readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
  },
  position: GenericVertexAttributeLike,
  skinned: boolean,
  snap: GeometryVersionSnapshot,
): boolean {
  const attrs = geometry.attributes;
  if (
    !doesAttrVersionMatch(position, snap.posAttr, snap.posVer) ||
    !doesAttrVersionMatch(
      readGeometryAttrFast(geometry, attrs, 'normal'),
      snap.normAttr,
      snap.normVer,
    ) ||
    !doesAttrVersionMatch(readGeometryAttrFast(geometry, attrs, 'uv'), snap.uvAttr, snap.uvVer)
  ) {
    return false;
  }
  return doExtraSecondaryGeometryAttrsMatch(geometry, attrs, skinned, snap);
}

function sliceFourByteAlignedBytes(
  raw: ArrayBufferView,
  startByte: number,
  endByte: number,
): Uint8Array {
  const byteLength = endByte - startByte;
  const view = new Uint8Array(raw.buffer, raw.byteOffset + startByte, byteLength);
  if ((byteLength & 3) === 0) return view;
  const padded = new Uint8Array((byteLength + 3) & ~3);
  padded.set(view);
  return padded;
}

function collectMergedAlignedByteIntervals(
  ranges: readonly { start: number; count: number }[],
  bytesPerElement: number,
  totalBytes: number,
): { startByte: number; endByte: number }[] {
  const intervals: { startByte: number; endByte: number }[] = [];
  for (const range of ranges) {
    if (range.count <= 0) continue;
    const startByte = Math.max(0, Math.min(totalBytes, range.start * bytesPerElement)) & ~3;
    const rawEnd = Math.max(
      startByte,
      Math.min(totalBytes, (range.start + range.count) * bytesPerElement),
    );
    const endByte = Math.min(totalBytes, (rawEnd + 3) & ~3);
    if (endByte > startByte) intervals.push({ startByte, endByte });
  }
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a.startByte - b.startByte);
  const merged: { startByte: number; endByte: number }[] = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.startByte <= last.endByte) {
      last.endByte = Math.max(last.endByte, interval.endByte);
    } else {
      merged.push({ startByte: interval.startByte, endByte: interval.endByte });
    }
  }
  return merged;
}

export function extractAlignedIndexUpdateSlices(
  indexAttr: GenericVertexAttributeLike,
  expectedCount: number,
  expectedUint32: boolean,
): readonly { readonly bytes: Uint8Array; readonly byteOffset: number }[] | undefined {
  const raw = indexAttr.array;
  if (
    indexAttr.count !== expectedCount ||
    !(raw instanceof Uint16Array || raw instanceof Uint32Array) ||
    raw instanceof Uint32Array !== expectedUint32
  ) {
    return undefined;
  }
  const bytesPerElement = expectedUint32 ? 4 : 2;
  const totalBytes = expectedCount * bytesPerElement;
  if (raw.byteLength < totalBytes || totalBytes <= 0) return undefined;
  const ranges = (
    indexAttr as unknown as { updateRanges?: readonly { start: number; count: number }[] }
  ).updateRanges;
  if (ranges && ranges.length > 0 && ranges.length <= 8) {
    const merged = collectMergedAlignedByteIntervals(ranges, bytesPerElement, totalBytes);
    if (merged.length > 0) {
      return merged.map((interval) => ({
        bytes: sliceFourByteAlignedBytes(raw, interval.startByte, interval.endByte),
        byteOffset: interval.startByte,
      }));
    }
  }
  return [{ bytes: sliceFourByteAlignedBytes(raw, 0, totalBytes), byteOffset: 0 }];
}

export function doesGeometryVersionSnapshotMatch(
  geometry: {
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
    readonly groups: readonly unknown[];
    readonly drawRange: { readonly start: number; readonly count: number };
  },
  position: GenericVertexAttributeLike,
  skinned: boolean,
  snap: GeometryVersionSnapshot,
): boolean {
  const dr = geometry.drawRange;
  if (
    geometry.groups.length !== snap.groupCount ||
    dr.start !== snap.drawStart ||
    dr.count !== snap.drawCount
  ) {
    return false;
  }
  const raw = geometry as typeof geometry & RawGeometrySnapshotFields;
  if (
    !skinned &&
    !snap.hasSecondaryAttrs &&
    snap.hasNonInterleavedCore &&
    raw.attributes !== undefined &&
    raw.index !== undefined
  ) {
    return doesSimpleCoreGeometryMatch(position, raw.attributes, raw.index, snap);
  }
  return (
    doesAttrVersionMatch(position, snap.posAttr, snap.posVer) &&
    doSecondaryGeometryAttrsMatch(geometry, skinned, snap)
  );
}

export function buildGenericGeometryVersionSignature(
  geometry: {
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
    readonly groups: readonly unknown[];
    readonly drawRange: { readonly start: number; readonly count: number };
  },
  position: GenericVertexAttributeLike,
  options: PackGeometryStreamsOptions,
): string {
  const fmtAttr = (attr?: GenericVertexAttributeLike | null) => {
    if (!attr) return '-1';
    const ident =
      (attr as { uuid?: string; id?: number }).uuid ?? (attr as { id?: number }).id ?? '';
    return `${ident}@${readAttributeVersion(attr)}`;
  };
  const attrVer = (name: string) => fmtAttr(geometry.getAttribute(name));
  const skinPart = options.skinned ? `${attrVer('skinIndex')}:${attrVer('skinWeight')}` : '';
  const groupPart = options.customGroups
    ? options.customGroups
        .map((group) => `${group.active !== false ? 1 : 0},${group.start},${group.count}`)
        .join(';')
    : geometry.groups.length;
  const morphPart = options.morphInfluences
    ? options.morphInfluences.map((weight) => weight.toFixed(4)).join(',')
    : '';
  return `${fmtAttr(position)}:${attrVer('normal')}:${attrVer('uv')}:${attrVer('uv1')}:${attrVer('tangent')}:${attrVer('color')}:${skinPart}:${fmtAttr(geometry.getIndex())}:${geometry.drawRange.start}:${geometry.drawRange.count}:${groupPart}:${morphPart}`;
}

type RangedVertexAttr = GenericVertexAttributeLike & {
  readonly updateRanges?: readonly { readonly start: number; readonly count: number }[];
  clearUpdateRanges?: () => void;
};

function resolveDirtyRangedFloat32(
  attr: GenericVertexAttributeLike | undefined,
  dirty: boolean,
  itemSize: number,
  vertexCount: number,
): {
  readonly arr: Float32Array;
  readonly ranges: readonly { readonly start: number; readonly count: number }[];
  readonly ranged: RangedVertexAttr;
} | null {
  if (!dirty) return null;
  if (!attr || attr.itemSize !== itemSize) return null;
  const arr = getDenseFloat32Array(attr, itemSize, vertexCount);
  const ranged = attr as RangedVertexAttr;
  const ranges = ranged.updateRanges;
  if (!arr || !ranges || ranges.length === 0) return null;
  return { arr, ranges, ranged };
}

function rescanDenseStagingBounds(
  out: Float32Array,
  vertexCount: number,
): { readonly boundsMin: [number, number, number]; readonly boundsMax: [number, number, number] } {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0, b = 0; i < vertexCount; i++, b += 12) {
    const x = out[b] as number;
    const y = out[b + 1] as number;
    const z = out[b + 2] as number;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { boundsMin: [minX, minY, minZ], boundsMax: [maxX, maxY, maxZ] };
}

function didShrinkPreviousExtreme(
  ox: number,
  oy: number,
  oz: number,
  px: number,
  py: number,
  pz: number,
  prevMin: readonly [number, number, number],
  prevMax: readonly [number, number, number],
): boolean {
  return (
    (ox === prevMin[0] && px > prevMin[0]) ||
    (ox === prevMax[0] && px < prevMax[0]) ||
    (oy === prevMin[1] && py > prevMin[1]) ||
    (oy === prevMax[1] && py < prevMax[1]) ||
    (oz === prevMin[2] && pz > prevMin[2]) ||
    (oz === prevMax[2] && pz < prevMax[2])
  );
}

function patchDensePositionRanges(
  out: Float32Array,
  vertexCount: number,
  posF: Float32Array,
  ranges: readonly { readonly start: number; readonly count: number }[],
  prevMin: readonly [number, number, number],
  prevMax: readonly [number, number, number],
): { readonly boundsMin: [number, number, number]; readonly boundsMax: [number, number, number] } {
  let minX = prevMin[0];
  let minY = prevMin[1];
  let minZ = prevMin[2];
  let maxX = prevMax[0];
  let maxY = prevMax[1];
  let maxZ = prevMax[2];
  let needRescan = false;
  for (let r = 0; r < ranges.length; r++) {
    const rng = ranges[r];
    if (!rng || rng.count <= 0) continue;
    const startV = Math.max(0, Math.floor(rng.start / 3));
    const endV = Math.min(vertexCount, Math.ceil((rng.start + rng.count) / 3));
    for (let i = startV; i < endV; i++) {
      const b = i * 12;
      const i3 = i * 3;
      const ox = out[b] as number;
      const oy = out[b + 1] as number;
      const oz = out[b + 2] as number;
      const px = posF[i3] as number;
      const py = posF[i3 + 1] as number;
      const pz = posF[i3 + 2] as number;
      out[b] = px;
      out[b + 1] = py;
      out[b + 2] = pz;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
      if (!needRescan && didShrinkPreviousExtreme(ox, oy, oz, px, py, pz, prevMin, prevMax)) {
        needRescan = true;
      }
    }
  }
  return needRescan
    ? rescanDenseStagingBounds(out, vertexCount)
    : { boundsMin: [minX, minY, minZ], boundsMax: [maxX, maxY, maxZ] };
}

function patchDenseNormalRanges(
  out: Float32Array,
  vertexCount: number,
  normF: Float32Array,
  ranges: readonly { readonly start: number; readonly count: number }[],
  recomputeFallbackTangent: boolean,
): void {
  for (let r = 0; r < ranges.length; r++) {
    const rng = ranges[r];
    if (!rng || rng.count <= 0) continue;
    const startV = Math.max(0, Math.floor(rng.start / 3));
    const endV = Math.min(vertexCount, Math.ceil((rng.start + rng.count) / 3));
    for (let i = startV; i < endV; i++) {
      const b = i * 12;
      const i3 = i * 3;
      const nx = normF[i3] as number;
      const ny = normF[i3 + 1] as number;
      const nz = normF[i3 + 2] as number;
      out[b + 3] = nx;
      out[b + 4] = ny;
      out[b + 5] = nz;
      if (recomputeFallbackTangent) {
        writeDenseFallbackTangent(out, b, nx, ny, nz, true);
      }
    }
  }
}

function patchDenseUvRanges(
  out: Float32Array,
  vertexCount: number,
  uvF: Float32Array,
  ranges: readonly { readonly start: number; readonly count: number }[],
): void {
  for (let r = 0; r < ranges.length; r++) {
    const rng = ranges[r];
    if (!rng || rng.count <= 0) continue;
    const startV = Math.max(0, Math.floor(rng.start / 2));
    const endV = Math.min(vertexCount, Math.ceil((rng.start + rng.count) / 2));
    for (let i = startV; i < endV; i++) {
      const b = i * 12;
      const i2 = i * 2;
      out[b + 6] = uvF[i2] as number;
      out[b + 7] = uvF[i2 + 1] as number;
    }
  }
}

function isGeometryEligibleForRangePatch(
  geometry: {
    readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
    readonly groups: readonly unknown[];
    readonly drawRange: { readonly start: number; readonly count: number };
  },
  snap: GeometryVersionSnapshot,
  options: PackGeometryStreamsOptions,
): boolean {
  if (
    options.skinned ||
    options.wireframe ||
    options.lineLoop ||
    (options.topology ?? 'triangle-list') !== 'triangle-list' ||
    (options.uvChannel ?? 0) !== 0 ||
    snap.colAttr !== undefined
  ) {
    return false;
  }
  if (
    geometry.groups.length !== snap.groupCount ||
    geometry.drawRange.start !== snap.drawStart ||
    geometry.drawRange.count !== snap.drawCount ||
    !doesAttrVersionMatch(geometry.getIndex(), snap.idxAttr, snap.idxVer)
  ) {
    return false;
  }
  return doExtraSecondaryGeometryAttrsMatch(geometry, geometry.attributes, false, snap);
}

/** Patches dirty `updateRanges` on `position`, `normal`, and `uv` in place into `stagingVertices`. */
export function tryPatchDenseStaticVertexRanges(
  stagingVertices: Float32Array,
  vertexCount: number,
  prevBoundsMin: readonly [number, number, number],
  prevBoundsMax: readonly [number, number, number],
  geometry: {
    readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
    getAttribute(name: string): GenericVertexAttributeLike | undefined;
    getIndex(): GenericVertexAttributeLike | null;
    readonly groups: readonly unknown[];
    readonly drawRange: { readonly start: number; readonly count: number };
  },
  position: GenericVertexAttributeLike,
  snap: GeometryVersionSnapshot,
  options: PackGeometryStreamsOptions,
):
  | { readonly boundsMin: [number, number, number]; readonly boundsMax: [number, number, number] }
  | undefined {
  if (
    vertexCount <= 0 ||
    stagingVertices.length !== vertexCount * 12 ||
    !isGeometryEligibleForRangePatch(geometry, snap, options)
  ) {
    return undefined;
  }
  const attrs = geometry.attributes;
  const normAttr = readGeometryAttrFast(geometry, attrs, 'normal');
  const uvAttr = readGeometryAttrFast(geometry, attrs, 'uv');
  if (position !== snap.posAttr || normAttr !== snap.normAttr || uvAttr !== snap.uvAttr) {
    return undefined;
  }
  const posDirty = readAttributeVersion(position) !== snap.posVer;
  const normDirty = readAttributeVersion(normAttr) !== snap.normVer;
  const uvDirty = readAttributeVersion(uvAttr) !== snap.uvVer;
  if (!posDirty && !normDirty && !uvDirty) return undefined;

  const posSpec = resolveDirtyRangedFloat32(position, posDirty, 3, vertexCount);
  const normSpec = resolveDirtyRangedFloat32(normAttr, normDirty, 3, vertexCount);
  const uvSpec = resolveDirtyRangedFloat32(uvAttr, uvDirty, 2, vertexCount);
  if ((posDirty && !posSpec) || (normDirty && !normSpec) || (uvDirty && !uvSpec)) {
    return undefined;
  }

  const nextBounds = posSpec
    ? patchDensePositionRanges(
        stagingVertices,
        vertexCount,
        posSpec.arr,
        posSpec.ranges,
        prevBoundsMin,
        prevBoundsMax,
      )
    : {
        boundsMin: [prevBoundsMin[0], prevBoundsMin[1], prevBoundsMin[2]] as [
          number,
          number,
          number,
        ],
        boundsMax: [prevBoundsMax[0], prevBoundsMax[1], prevBoundsMax[2]] as [
          number,
          number,
          number,
        ],
      };
  posSpec?.ranged.clearUpdateRanges?.();
  if (normSpec) {
    patchDenseNormalRanges(
      stagingVertices,
      vertexCount,
      normSpec.arr,
      normSpec.ranges,
      snap.tanAttr === undefined,
    );
    normSpec.ranged.clearUpdateRanges?.();
  }
  if (uvSpec) {
    patchDenseUvRanges(stagingVertices, vertexCount, uvSpec.arr, uvSpec.ranges);
    uvSpec.ranged.clearUpdateRanges?.();
  }
  return nextBounds;
}
