// Stage 2B asset-level integer position grid quantization and octahedral normal/tangent
// compression for Cluster LOD streaming Detail Pages (`FXCP` v2):
// - Quantizes all vertices on ONE shared asset-level power-of-two integer grid before
//   subtracting per-page integer `minQ`, guaranteeing 0.0 cross-page and cross-LOD seam cracks.
// - Preserves independent per-vertex attributes (hard-edge normals, UV seams, mirrored-UV
//   tangent handedness `w = +-1`).
// - Provides bounds/error/seam round-trip verification so adoption is strictly evidence-driven.

import type { ClusterLodAsset } from './cluster-lod-contract.js';
import type {
  ClusterLodDetailPage,
  ClusterLodDetailPageClusterEntry,
  ClusterLodRootPack,
} from './cluster-lod-streaming-pack.js';

const DETAIL_PAGE_MAGIC_V2 = 0x5043_5846;

function fnv1a32Local(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let h = 0x811c_9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i] as number;
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return h >>> 0;
}

export type ClusterLodPageCompressionMode =
  | 'uncompressed'
  | 'quantized-pos'
  | 'quantized-pos-oct-normal';

export const CLUSTER_LOD_DETAIL_PAGE_COMPRESSED_VERSION = 2 as const;

const MODE_QUANTIZED_POS = 1;
const MODE_QUANTIZED_POS_OCT_NORMAL = 2;
/** Maximum safe absolute quantized integer coordinate so `minQ` and `minQ + u16` never overflow i32. */
const MAX_QUANTIZED_I32_ABS = 0x7fff_0000;
const MAX_QUANTIZED_U16_DELTA = 65535;
const SAFE_TARGET_U16_DELTA = 65530;
const MIN_QUANT_SHIFT = -24;
const MAX_QUANT_SHIFT = 24;

export interface ClusterLodAssetPositionGrid {
  /** Power-of-two quantization shift (`gridStep = 2^quantShift`). */
  readonly quantShift: number;
  /** Uniform asset-level grid spacing (`2^quantShift`). */
  readonly gridStep: number;
}

/**
 * Computes one uniform asset-level power-of-two position grid step so every vertex across
 * all pages and LOD levels quantizes to the exact same signed-i32 integer lattice
 * (`Math.round(p / step)`), while ensuring every page's quantized span fits inside `uint16`
 * (`<= 65535`) and every absolute quantized coordinate fits safely inside `int32`
 * (`|q| <= 0x7fff_0000`) for both positive and negative large offsets.
 *
 * Throws `RangeError` if bounds/shift are non-finite or cannot fit within `int32` + `uint16`
 * bounds even at the coarsest permitted shift.
 */
export function computeAssetPositionGrid(
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  targetQuantShift = -10,
): ClusterLodAssetPositionGrid {
  for (let i = 0; i < 3; i++) {
    const lo = boundsMin[i] as number;
    const hi = boundsMax[i] as number;
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      throw new RangeError(
        `Non-finite asset bounds cannot be quantized (axis ${i}: [${lo}, ${hi}])`,
      );
    }
    if (lo > hi) {
      throw new RangeError(`Invalid inverted asset bounds on axis ${i}: min ${lo} > max ${hi}`);
    }
  }
  if (!Number.isFinite(targetQuantShift)) {
    throw new RangeError(`Non-finite targetQuantShift: ${targetQuantShift}`);
  }
  const spanX = boundsMax[0] - boundsMin[0];
  const spanY = boundsMax[1] - boundsMin[1];
  const spanZ = boundsMax[2] - boundsMin[2];
  const maxSpan = Math.max(spanX, spanY, spanZ, 0);
  const maxAbs = Math.max(
    Math.abs(boundsMin[0]),
    Math.abs(boundsMin[1]),
    Math.abs(boundsMin[2]),
    Math.abs(boundsMax[0]),
    Math.abs(boundsMax[1]),
    Math.abs(boundsMax[2]),
    0,
  );
  if (!Number.isFinite(maxSpan) || !Number.isFinite(maxAbs)) {
    throw new RangeError('Asset bounds overflow finite span/magnitude range');
  }

  let shift = Math.min(MAX_QUANT_SHIFT, Math.max(MIN_QUANT_SHIFT, Math.trunc(targetQuantShift)));
  while (shift < MAX_QUANT_SHIFT) {
    const step = 2 ** shift;
    if (
      step > 0 &&
      Number.isFinite(step) &&
      maxSpan / step <= SAFE_TARGET_U16_DELTA &&
      maxAbs / step <= MAX_QUANTIZED_I32_ABS
    ) {
      break;
    }
    shift++;
  }
  const gridStep = 2 ** shift;
  if (
    !Number.isFinite(gridStep) ||
    gridStep <= 0 ||
    maxSpan / gridStep > SAFE_TARGET_U16_DELTA ||
    maxAbs / gridStep > MAX_QUANTIZED_I32_ABS
  ) {
    throw new RangeError(
      `Asset bounds (maxSpan=${maxSpan}, maxAbs=${maxAbs}) exceed int32/uint16 quantization capacity even at shift=${shift}`,
    );
  }
  return { quantShift: shift, gridStep };
}

function quantizeCoordStrict(val: number, gridStep: number, axis: string): number {
  if (!Number.isFinite(val)) {
    throw new RangeError(`Non-finite vertex position on ${axis}: ${val}`);
  }
  const q = Math.round(val / gridStep);
  if (!Number.isFinite(q) || Math.abs(q) > MAX_QUANTIZED_I32_ABS) {
    throw new RangeError(
      `Quantized coordinate ${q} (pos=${val}, gridStep=${gridStep}) exceeds safe int32 range`,
    );
  }
  return q;
}

/** Snaps all vertex positions in a 48-byte vertex buffer onto the shared asset integer grid. */
export function snapVertexBufferToAssetGrid(
  vertexBytes: Uint8Array,
  vertexCount: number,
  vertexStrideBytes: number,
  gridStep: number,
): Uint8Array {
  if (!Number.isFinite(gridStep) || gridStep <= 0) {
    throw new RangeError(`Invalid gridStep: ${gridStep}`);
  }
  const out = vertexBytes.slice();
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let v = 0; v < vertexCount; v++) {
    const off = v * vertexStrideBytes;
    const qx = quantizeCoordStrict(dv.getFloat32(off + 0, true), gridStep, 'x');
    const qy = quantizeCoordStrict(dv.getFloat32(off + 4, true), gridStep, 'y');
    const qz = quantizeCoordStrict(dv.getFloat32(off + 8, true), gridStep, 'z');
    dv.setFloat32(off + 0, qx * gridStep, true);
    dv.setFloat32(off + 4, qy * gridStep, true);
    dv.setFloat32(off + 8, qz * gridStep, true);
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function encodeOctSnorm16(nx: number, ny: number, nz: number): readonly [number, number] {
  const len = Math.hypot(nx, ny, nz);
  const x = len > 1e-8 ? nx / len : 0;
  const y = len > 1e-8 ? ny / len : 1;
  const z = len > 1e-8 ? nz / len : 0;
  const invL1 = 1 / (Math.abs(x) + Math.abs(y) + Math.abs(z));
  let ox = x * invL1;
  let oy = y * invL1;
  if (z < 0) {
    const oldX = ox;
    ox = (1 - Math.abs(oy)) * (oldX >= 0 ? 1 : -1);
    oy = (1 - Math.abs(oldX)) * (oy >= 0 ? 1 : -1);
  }
  return [
    clamp(Math.round(ox * 32767), -32767, 32767),
    clamp(Math.round(oy * 32767), -32767, 32767),
  ];
}

function decodeOctSnorm16(sx: number, sy: number): readonly [number, number, number] {
  let x = clamp(sx / 32767, -1, 1);
  let y = clamp(sy / 32767, -1, 1);
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const oldX = x;
    x = (1 - Math.abs(y)) * (oldX >= 0 ? 1 : -1);
    y = (1 - Math.abs(oldX)) * (y >= 0 ? 1 : -1);
  }
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function quantizePagePositionsStrict(
  srcDv: DataView,
  vertexCount: number,
  vertexStrideBytes: number,
  gridStep: number,
  pageId: number,
): {
  readonly qPos: Int32Array;
  readonly minQx: number;
  readonly minQy: number;
  readonly minQz: number;
} {
  const qPos = new Int32Array(vertexCount * 3);
  if (vertexCount === 0) {
    return { qPos, minQx: 0, minQy: 0, minQz: 0 };
  }
  let minQx = MAX_QUANTIZED_I32_ABS;
  let minQy = MAX_QUANTIZED_I32_ABS;
  let minQz = MAX_QUANTIZED_I32_ABS;
  let maxQx = -MAX_QUANTIZED_I32_ABS;
  let maxQy = -MAX_QUANTIZED_I32_ABS;
  let maxQz = -MAX_QUANTIZED_I32_ABS;
  for (let v = 0; v < vertexCount; v++) {
    const off = v * vertexStrideBytes;
    const qx = quantizeCoordStrict(srcDv.getFloat32(off + 0, true), gridStep, 'x');
    const qy = quantizeCoordStrict(srcDv.getFloat32(off + 4, true), gridStep, 'y');
    const qz = quantizeCoordStrict(srcDv.getFloat32(off + 8, true), gridStep, 'z');
    qPos[v * 3 + 0] = qx;
    qPos[v * 3 + 1] = qy;
    qPos[v * 3 + 2] = qz;
    if (qx < minQx) minQx = qx;
    if (qy < minQy) minQy = qy;
    if (qz < minQz) minQz = qz;
    if (qx > maxQx) maxQx = qx;
    if (qy > maxQy) maxQy = qy;
    if (qz > maxQz) maxQz = qz;
  }
  if (
    maxQx - minQx > MAX_QUANTIZED_U16_DELTA ||
    maxQy - minQy > MAX_QUANTIZED_U16_DELTA ||
    maxQz - minQz > MAX_QUANTIZED_U16_DELTA
  ) {
    throw new RangeError(
      `Detail page ${pageId} quantized span (${maxQx - minQx}, ${maxQy - minQy}, ${maxQz - minQz}) exceeds uint16 max ${MAX_QUANTIZED_U16_DELTA}`,
    );
  }
  return { qPos, minQx, minQy, minQz };
}

function writeCompressedPageVertices(
  dv: DataView,
  startCursor: number,
  srcDv: DataView,
  qPos: Int32Array,
  minQx: number,
  minQy: number,
  minQz: number,
  vertexCount: number,
  vertexStrideBytes: number,
  mode: Exclude<ClusterLodPageCompressionMode, 'uncompressed'>,
): number {
  const packedVertStride = mode === 'quantized-pos-oct-normal' ? 24 : 44;
  let cursor = startCursor;
  for (let v = 0; v < vertexCount; v++) {
    const srcOff = v * vertexStrideBytes;
    dv.setUint16(cursor + 0, clamp((qPos[v * 3 + 0] as number) - minQx, 0, 65535), true);
    dv.setUint16(cursor + 2, clamp((qPos[v * 3 + 1] as number) - minQy, 0, 65535), true);
    dv.setUint16(cursor + 4, clamp((qPos[v * 3 + 2] as number) - minQz, 0, 65535), true);
    const nx = srcDv.getFloat32(srcOff + 12, true);
    const ny = srcDv.getFloat32(srcOff + 16, true);
    const nz = srcDv.getFloat32(srcOff + 20, true);
    const u = srcDv.getFloat32(srcOff + 24, true);
    const tv = srcDv.getFloat32(srcOff + 28, true);
    const tx = srcDv.getFloat32(srcOff + 32, true);
    const ty = srcDv.getFloat32(srcOff + 36, true);
    const tz = srcDv.getFloat32(srcOff + 40, true);
    const tw = srcDv.getFloat32(srcOff + 44, true);
    if (mode === 'quantized-pos-oct-normal') {
      const [onx, ony] = encodeOctSnorm16(nx, ny, nz);
      const [otx, oty] = encodeOctSnorm16(tx, ty, tz);
      dv.setInt16(cursor + 6, tw < 0 ? -1 : 1, true);
      dv.setInt16(cursor + 8, onx, true);
      dv.setInt16(cursor + 10, ony, true);
      dv.setInt16(cursor + 12, otx, true);
      dv.setInt16(cursor + 14, oty, true);
      dv.setFloat32(cursor + 16, u, true);
      dv.setFloat32(cursor + 20, tv, true);
    } else {
      dv.setUint16(cursor + 6, 0, true);
      dv.setFloat32(cursor + 8, nx, true);
      dv.setFloat32(cursor + 12, ny, true);
      dv.setFloat32(cursor + 16, nz, true);
      dv.setFloat32(cursor + 20, u, true);
      dv.setFloat32(cursor + 24, tv, true);
      dv.setFloat32(cursor + 28, tx, true);
      dv.setFloat32(cursor + 32, ty, true);
      dv.setFloat32(cursor + 36, tz, true);
      dv.setFloat32(cursor + 40, tw, true);
    }
    cursor += packedVertStride;
  }
  return cursor;
}

function writePackedPageIndices(
  dv: DataView,
  cursor: number,
  indices: Uint32Array,
  indexBytesPerElem: number,
): void {
  if (indexBytesPerElem === 2) {
    for (let i = 0; i < indices.length; i++) {
      dv.setUint16(cursor + i * 2, (indices[i] as number) & 0xffff, true);
    }
    return;
  }
  for (let i = 0; i < indices.length; i++) {
    dv.setUint32(cursor + i * 4, (indices[i] as number) >>> 0, true);
  }
}

/**
 * Encodes a detail page in `FXCP` v2 compressed format using the shared asset-level integer
 * position grid + optional octahedral 16-bit normal/tangent compression + 16-bit local indices.
 */
export function encodeCompressedDetailPageBinary(args: {
  readonly generation: number;
  readonly pageId: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array;
  readonly clusters: readonly ClusterLodDetailPageClusterEntry[];
  readonly mode: Exclude<ClusterLodPageCompressionMode, 'uncompressed'>;
  readonly gridStep: number;
}): { readonly bytes: Uint8Array; readonly checksum: number } {
  const { vertexCount, vertexStrideBytes, vertexBytes, indices, clusters, mode, gridStep } = args;
  if (!Number.isFinite(gridStep) || gridStep <= 0) {
    throw new RangeError(`Invalid gridStep: ${gridStep}`);
  }
  if (vertexStrideBytes !== 48) {
    throw new RangeError(
      `Compressed detail pages require 48-byte vertices (got ${vertexStrideBytes})`,
    );
  }
  const srcDv = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  const { qPos, minQx, minQy, minQz } = quantizePagePositionsStrict(
    srcDv,
    vertexCount,
    vertexStrideBytes,
    gridStep,
    args.pageId,
  );

  const indexBytesPerElem = vertexCount <= 65535 ? 2 : 4;
  const packedVertStride = mode === 'quantized-pos-oct-normal' ? 24 : 44;
  const headerBytes = 60;
  const totalBytes =
    headerBytes +
    clusters.length * 12 +
    vertexCount * packedVertStride +
    indices.length * indexBytesPerElem;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, DETAIL_PAGE_MAGIC_V2, true);
  dv.setUint32(4, CLUSTER_LOD_DETAIL_PAGE_COMPRESSED_VERSION, true);
  dv.setUint32(8, args.generation >>> 0, true);
  dv.setUint32(12, args.pageId >>> 0, true);
  dv.setUint32(16, vertexStrideBytes >>> 0, true);
  dv.setUint32(20, vertexCount >>> 0, true);
  dv.setUint32(24, indices.length >>> 0, true);
  dv.setUint32(28, clusters.length >>> 0, true);
  dv.setUint32(
    36,
    mode === 'quantized-pos-oct-normal' ? MODE_QUANTIZED_POS_OCT_NORMAL : MODE_QUANTIZED_POS,
    true,
  );
  dv.setUint32(40, indexBytesPerElem >>> 0, true);
  dv.setFloat32(44, gridStep, true);
  dv.setInt32(48, minQx, true);
  dv.setInt32(52, minQy, true);
  dv.setInt32(56, minQz, true);

  let cursor = headerBytes;
  for (const cl of clusters) {
    dv.setUint32(cursor, cl.clusterId >>> 0, true);
    dv.setUint32(cursor + 4, cl.localFirstIndex >>> 0, true);
    dv.setUint32(cursor + 8, cl.indexCount >>> 0, true);
    cursor += 12;
  }
  cursor = writeCompressedPageVertices(
    dv,
    cursor,
    srcDv,
    qPos,
    minQx,
    minQy,
    minQz,
    vertexCount,
    vertexStrideBytes,
    mode,
  );
  writePackedPageIndices(dv, cursor, indices, indexBytesPerElem);

  const checksum = fnv1a32Local(out, 36, out.byteLength);
  dv.setUint32(32, checksum, true);
  return { bytes: out, checksum };
}

interface ParsedCompressedPageHeader {
  readonly generation: number;
  readonly pageId: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly clusterCount: number;
  readonly storedChecksum: number;
  readonly modeCode: number;
  readonly indexBytesPerElem: number;
  readonly gridStep: number;
  readonly minQx: number;
  readonly minQy: number;
  readonly minQz: number;
  readonly packedVertStride: number;
}

function parseCompressedPageHeader(
  bytes: Uint8Array,
  dv: DataView,
): ParsedCompressedPageHeader | undefined {
  if (bytes.byteLength < 60) return undefined;
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  if (magic !== DETAIL_PAGE_MAGIC_V2 || version !== CLUSTER_LOD_DETAIL_PAGE_COMPRESSED_VERSION) {
    return undefined;
  }
  const storedChecksum = dv.getUint32(32, true);
  if (fnv1a32Local(bytes, 36, bytes.byteLength) !== storedChecksum) return undefined;
  const vertexStrideBytes = dv.getUint32(16, true);
  const vertexCount = dv.getUint32(20, true);
  const indexCount = dv.getUint32(24, true);
  const clusterCount = dv.getUint32(28, true);
  const modeCode = dv.getUint32(36, true);
  const indexBytesPerElem = dv.getUint32(40, true);
  const gridStep = dv.getFloat32(44, true);
  if (
    (modeCode !== MODE_QUANTIZED_POS && modeCode !== MODE_QUANTIZED_POS_OCT_NORMAL) ||
    (indexBytesPerElem !== 2 && indexBytesPerElem !== 4) ||
    vertexStrideBytes !== 48 ||
    !Number.isFinite(gridStep) ||
    gridStep <= 0
  ) {
    return undefined;
  }
  const packedVertStride = modeCode === MODE_QUANTIZED_POS_OCT_NORMAL ? 24 : 44;
  const expectedBytes =
    60 + clusterCount * 12 + vertexCount * packedVertStride + indexCount * indexBytesPerElem;
  if (bytes.byteLength !== expectedBytes) return undefined;
  return {
    generation: dv.getUint32(8, true),
    pageId: dv.getUint32(12, true),
    vertexStrideBytes,
    vertexCount,
    indexCount,
    clusterCount,
    storedChecksum,
    modeCode,
    indexBytesPerElem,
    gridStep,
    minQx: dv.getInt32(48, true),
    minQy: dv.getInt32(52, true),
    minQz: dv.getInt32(56, true),
    packedVertStride,
  };
}

function decodeCompressedPageVertices(
  dv: DataView,
  startCursor: number,
  hdr: ParsedCompressedPageHeader,
): { readonly vertexBytes: Uint8Array; readonly nextCursor: number } {
  const vertexBytes = new Uint8Array(hdr.vertexCount * 48);
  const outDv = new DataView(vertexBytes.buffer);
  let cursor = startCursor;
  for (let v = 0; v < hdr.vertexCount; v++) {
    const dst = v * 48;
    outDv.setFloat32(dst + 0, (hdr.minQx + dv.getUint16(cursor + 0, true)) * hdr.gridStep, true);
    outDv.setFloat32(dst + 4, (hdr.minQy + dv.getUint16(cursor + 2, true)) * hdr.gridStep, true);
    outDv.setFloat32(dst + 8, (hdr.minQz + dv.getUint16(cursor + 4, true)) * hdr.gridStep, true);
    if (hdr.modeCode === MODE_QUANTIZED_POS_OCT_NORMAL) {
      const tw = dv.getInt16(cursor + 6, true) < 0 ? -1 : 1;
      const [nx, ny, nz] = decodeOctSnorm16(
        dv.getInt16(cursor + 8, true),
        dv.getInt16(cursor + 10, true),
      );
      const [tx, ty, tz] = decodeOctSnorm16(
        dv.getInt16(cursor + 12, true),
        dv.getInt16(cursor + 14, true),
      );
      outDv.setFloat32(dst + 12, nx, true);
      outDv.setFloat32(dst + 16, ny, true);
      outDv.setFloat32(dst + 20, nz, true);
      outDv.setFloat32(dst + 24, dv.getFloat32(cursor + 16, true), true);
      outDv.setFloat32(dst + 28, dv.getFloat32(cursor + 20, true), true);
      outDv.setFloat32(dst + 32, tx, true);
      outDv.setFloat32(dst + 36, ty, true);
      outDv.setFloat32(dst + 40, tz, true);
      outDv.setFloat32(dst + 44, tw, true);
    } else {
      for (let f = 0; f < 9; f++) {
        outDv.setFloat32(dst + 12 + f * 4, dv.getFloat32(cursor + 8 + f * 4, true), true);
      }
    }
    cursor += hdr.packedVertStride;
  }
  return { vertexBytes, nextCursor: cursor };
}

function decodePackedPageIndices(
  dv: DataView,
  cursor: number,
  indexCount: number,
  indexBytesPerElem: number,
): Uint32Array {
  const indices = new Uint32Array(indexCount);
  if (indexBytesPerElem === 2) {
    for (let i = 0; i < indexCount; i++) {
      indices[i] = dv.getUint16(cursor + i * 2, true);
    }
    return indices;
  }
  for (let i = 0; i < indexCount; i++) {
    indices[i] = dv.getUint32(cursor + i * 4, true);
  }
  return indices;
}

/** Decodes an `FXCP` v2 compressed detail page into standard 48-byte vertex / u32 index buffers. */
export function decodeCompressedDetailPageBinary(
  bytes: Uint8Array,
): ClusterLodDetailPage | undefined {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdr = parseCompressedPageHeader(bytes, dv);
  if (hdr === undefined) return undefined;

  let cursor = 60;
  const clusters: ClusterLodDetailPageClusterEntry[] = [];
  for (let i = 0; i < hdr.clusterCount; i++) {
    clusters.push({
      clusterId: dv.getUint32(cursor, true),
      localFirstIndex: dv.getUint32(cursor + 4, true),
      indexCount: dv.getUint32(cursor + 8, true),
    });
    cursor += 12;
  }
  const { vertexBytes, nextCursor } = decodeCompressedPageVertices(dv, cursor, hdr);
  const indices = decodePackedPageIndices(dv, nextCursor, hdr.indexCount, hdr.indexBytesPerElem);

  return {
    version: 1,
    generation: hdr.generation,
    pageId: hdr.pageId,
    vertexStrideBytes: hdr.vertexStrideBytes,
    vertexCount: hdr.vertexCount,
    indexCount: hdr.indexCount,
    checksum: hdr.storedChecksum,
    clusters,
    vertexBytes,
    indices,
  };
}

export interface ClusterLodCompressionVerificationReport {
  readonly mode: ClusterLodPageCompressionMode;
  readonly gridStep: number;
  readonly downloadDetailBytes: number;
  readonly gpuExpandedDetailBytes: number;
  readonly downloadSavingsPct: number;
  readonly maxPositionError: number;
  readonly maxNormalAngleDeg: number;
  readonly maxUvError: number;
  readonly tangentSignMismatches: number;
  readonly crossPageSeamPairCount: number;
  readonly crossPageSeamMaxCrack: number;
  readonly maxBoundsDrift: number;
}

/**
 * Verifies decoded streaming pages against the source `ClusterLodAsset`:
 * checks position error, normal angle error, UV preservation, mirrored-UV tangent sign,
 * bounds drift, and exact cross-page seam crack distance (MUST be 0.0 under shared grid!).
 */
export function verifyClusterLodStreamingCompression(
  sourceAsset: ClusterLodAsset,
  rootPack: ClusterLodRootPack,
  decodedPages: readonly ClusterLodDetailPage[],
  encodedDetailBlobs: readonly Uint8Array[],
  mode: ClusterLodPageCompressionMode,
  gridStep: number,
): ClusterLodCompressionVerificationReport {
  const srcDv = new DataView(
    sourceAsset.vertexBytes.buffer,
    sourceAsset.vertexBytes.byteOffset,
    sourceAsset.vertexBytes.byteLength,
  );
  const stride = sourceAsset.header.vertexStrideBytes;
  let maxPositionError = 0;
  let maxNormalAngleDeg = 0;
  let maxUvError = 0;
  let tangentSignMismatches = 0;
  let downloadDetailBytes = 0;
  let gpuExpandedDetailBytes = 0;
  for (const b of encodedDetailBlobs) downloadDetailBytes += b.byteLength;

  // Map exact source-position key -> list of { pageId, decodedPos } across all pages + root
  const seamMap = new Map<string, { pageId: number; x: number; y: number; z: number }[]>();
  const recordSeam = (
    sx: number,
    sy: number,
    sz: number,
    pageId: number,
    dx: number,
    dy: number,
    dz: number,
  ) => {
    const key = `${sx.toFixed(6)},${sy.toFixed(6)},${sz.toFixed(6)}`;
    let list = seamMap.get(key);
    if (list === undefined) {
      list = [];
      seamMap.set(key, list);
    }
    list.push({ pageId, x: dx, y: dy, z: dz });
  };

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  const inspectVerts = (
    pageId: number,
    srcClusterId: number,
    localFirst: number,
    idxCount: number,
    pageIndices: Uint32Array,
    pageVertBytes: Uint8Array,
  ) => {
    const srcC = sourceAsset.clusters[srcClusterId];
    if (srcC === undefined) return;
    const dstDv = new DataView(
      pageVertBytes.buffer,
      pageVertBytes.byteOffset,
      pageVertBytes.byteLength,
    );
    for (let i = 0; i < idxCount; i++) {
      const srcV = sourceAsset.indices[srcC.firstIndex + i] as number;
      const dstV = pageIndices[localFirst + i] as number;
      const sOff = srcV * stride;
      const dOff = dstV * stride;

      const sx = srcDv.getFloat32(sOff + 0, true);
      const sy = srcDv.getFloat32(sOff + 4, true);
      const sz = srcDv.getFloat32(sOff + 8, true);
      const dx = dstDv.getFloat32(dOff + 0, true);
      const dy = dstDv.getFloat32(dOff + 4, true);
      const dz = dstDv.getFloat32(dOff + 8, true);
      recordSeam(sx, sy, sz, pageId, dx, dy, dz);

      if (dx < minX) minX = dx;
      if (dy < minY) minY = dy;
      if (dz < minZ) minZ = dz;
      if (dx > maxX) maxX = dx;
      if (dy > maxY) maxY = dy;
      if (dz > maxZ) maxZ = dz;

      const posErr = Math.hypot(dx - sx, dy - sy, dz - sz);
      if (posErr > maxPositionError) maxPositionError = posErr;

      const snx = srcDv.getFloat32(sOff + 12, true);
      const sny = srcDv.getFloat32(sOff + 16, true);
      const snz = srcDv.getFloat32(sOff + 20, true);
      const dnx = dstDv.getFloat32(dOff + 12, true);
      const dny = dstDv.getFloat32(dOff + 16, true);
      const dnz = dstDv.getFloat32(dOff + 20, true);
      const sLen = Math.hypot(snx, sny, snz) || 1;
      const dLen = Math.hypot(dnx, dny, dnz) || 1;
      const dot = clamp((snx * dnx + sny * dny + snz * dnz) / (sLen * dLen), -1, 1);
      const deg = (Math.acos(dot) * 180) / Math.PI;
      if (deg > maxNormalAngleDeg) maxNormalAngleDeg = deg;

      const uErr = Math.max(
        Math.abs(dstDv.getFloat32(dOff + 24, true) - srcDv.getFloat32(sOff + 24, true)),
        Math.abs(dstDv.getFloat32(dOff + 28, true) - srcDv.getFloat32(sOff + 28, true)),
      );
      if (uErr > maxUvError) maxUvError = uErr;

      const stw = srcDv.getFloat32(sOff + 44, true) < 0 ? -1 : 1;
      const dtw = dstDv.getFloat32(dOff + 44, true) < 0 ? -1 : 1;
      if (stw !== dtw) tangentSignMismatches++;
    }
  };

  for (const rc of rootPack.rootClusters) {
    inspectVerts(
      -1,
      rc.clusterId,
      rc.localFirstIndex,
      rc.indexCount,
      rootPack.rootIndices,
      rootPack.rootVertexBytes,
    );
  }
  for (const page of decodedPages) {
    gpuExpandedDetailBytes += page.vertexBytes.byteLength + page.indices.byteLength;
    for (const cl of page.clusters) {
      inspectVerts(
        page.pageId,
        cl.clusterId,
        cl.localFirstIndex,
        cl.indexCount,
        page.indices,
        page.vertexBytes,
      );
    }
  }

  let crossPageSeamPairCount = 0;
  let crossPageSeamMaxCrack = 0;
  for (const entries of seamMap.values()) {
    if (entries.length < 2) continue;
    const first = entries[0] as { pageId: number; x: number; y: number; z: number };
    let sawOtherPage = false;
    for (let i = 1; i < entries.length; i++) {
      const e = entries[i] as { pageId: number; x: number; y: number; z: number };
      if (e.pageId !== first.pageId) {
        sawOtherPage = true;
        const crack = Math.hypot(e.x - first.x, e.y - first.y, e.z - first.z);
        if (crack > crossPageSeamMaxCrack) crossPageSeamMaxCrack = crack;
      }
    }
    if (sawOtherPage) crossPageSeamPairCount++;
  }

  const maxBoundsDrift = Number.isFinite(minX)
    ? Math.max(
        Math.abs(minX - sourceAsset.header.boundsMin[0]),
        Math.abs(minY - sourceAsset.header.boundsMin[1]),
        Math.abs(minZ - sourceAsset.header.boundsMin[2]),
        Math.abs(maxX - sourceAsset.header.boundsMax[0]),
        Math.abs(maxY - sourceAsset.header.boundsMax[1]),
        Math.abs(maxZ - sourceAsset.header.boundsMax[2]),
      )
    : 0;

  const downloadSavingsPct =
    gpuExpandedDetailBytes > 0
      ? Number(
          (((gpuExpandedDetailBytes - downloadDetailBytes) / gpuExpandedDetailBytes) * 100).toFixed(
            2,
          ),
        )
      : 0;

  return {
    mode,
    gridStep,
    downloadDetailBytes,
    gpuExpandedDetailBytes,
    downloadSavingsPct,
    maxPositionError,
    maxNormalAngleDeg,
    maxUvError,
    tangentSignMismatches,
    crossPageSeamPairCount,
    crossPageSeamMaxCrack,
    maxBoundsDrift,
  };
}
