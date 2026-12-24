// Versioned binary contract (`ClusterLodBin v1`), strict security and DAG topology
// validator, off-axis perspective sphere projection math, and CPU reference cut
// evaluator for GPU-Driven Cluster LOD static mesh hierarchies.

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type ClusterLodFallbackSubmesh,
  type ClusterLodMaterialRange,
  type ClusterLodMaterialTables,
  decodeClusterLodMaterialSectionBytes,
  encodeClusterLodMaterialSectionBytes,
  expectedMaterialSectionByteLength,
  isTrivialSingleSlotZeroMaterialTables,
  synthesizeSingleSlotMaterialTables,
  validateClusterLodMaterialTables,
} from './cluster-lod-material-table.js';
import {
  CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES,
  type ClusterLodRasterBounds,
  processRasterBounds,
  unpackMagnitude,
} from './cluster-lod-raster-bounds.js';

export { CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES, type ClusterLodRasterBounds };

/** Little-endian `'FXCL'` (`0x46, 0x58, 0x43, 0x4C`). */
export const CLUSTER_LOD_BIN_MAGIC = 0x4c43_5846;
export const CLUSTER_LOD_BIN_VERSION = 1 as const;
export const CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL = 2 as const;
export const CLUSTER_LOD_BIN_HEADER_BYTES = 304;
export const CLUSTER_LOD_DIGEST_BYTES = 72;

export const CLUSTER_LOD_GROUP_STRIDE_BYTES = 32;
export const CLUSTER_LOD_LEVEL_STRIDE_BYTES = 8;
export const CLUSTER_LOD_CLUSTER_STRIDE_BYTES = 32;
export const CLUSTER_LOD_INPUT_STRIDE_BYTES = 4;

/** Decision slot 0 is always accepted (`accept[0] = 1`). */
export const CLUSTER_LOD_FINEST_SENTINEL = 0;

/** Flag bits stored in `ClusterLodBinHeader.flags`. */
export const CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK = 1 << 0;
export const CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY = 1 << 1;
export const CLUSTER_LOD_HEADER_FLAG_LOCKED_HARD_EDGES = 1 << 2;
export const CLUSTER_LOD_HEADER_FLAG_MULTI_MATERIAL = 1 << 3;
/** Opt in to final-index raster bounds immediately following the fixed header. */
export const CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS = 1 << 4;

const MAX_U32 = 0xffff_ffff;
const MAX_SAFE_SECTION_BYTES = 0x7fff_ff00;

/** Decision slot `groupCount + 1` is never accepted (`accept[groupCount + 1] = 0`). */
export function clusterLodBeyondRootSentinel(groupCount: number): number {
  return (groupCount >>> 0) + 1;
}

/** Packs 16-bit `lodLevel` (low 16 bits) and 16-bit `highFlags` (high 16 bits) into `Group.flags`. */
export function packClusterLodGroupFlags(lodLevel: number, highFlags = 0): number {
  return ((lodLevel & 0xffff) | ((highFlags & 0xffff) << 16)) >>> 0;
}

export function unpackClusterLodGroupLevel(flags: number): number {
  return flags & 0xffff;
}

export function unpackClusterLodGroupHighFlags(flags: number): number {
  return (flags >>> 16) & 0xffff;
}

export interface ClusterLodSectionSpan {
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface ClusterLodSectionDirectory {
  readonly rasterBounds?: ClusterLodSectionSpan | undefined;
  readonly groups: ClusterLodSectionSpan;
  readonly levels: ClusterLodSectionSpan;
  readonly clusters: ClusterLodSectionSpan;
  readonly inputs: ClusterLodSectionSpan;
  readonly vertices: ClusterLodSectionSpan;
  readonly indices: ClusterLodSectionSpan;
  readonly fallbackIndices: ClusterLodSectionSpan;
  readonly materials?: ClusterLodSectionSpan | undefined;
}

export interface ClusterLodBinHeader {
  readonly magic: typeof CLUSTER_LOD_BIN_MAGIC;
  readonly version: typeof CLUSTER_LOD_BIN_VERSION | typeof CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL;
  readonly flags: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly clusterCount: number;
  readonly groupCount: number;
  readonly levelCount: number;
  readonly inputCount: number;
  readonly fallbackIndexCount: number;
  readonly attributeMask: number;
  readonly materialSectionCount?: number | undefined;
  readonly materialRangeCount?: number | undefined;
  readonly sourceGeometryDigest: string;
  readonly builderConfigDigest: string;
  readonly boundsSphere: readonly [number, number, number, number];
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly sections: ClusterLodSectionDirectory;
}

/** 32-byte GPU-ready replacement group record (`decisionSlot = groupIndex + 1`). */
export interface ClusterLodGroupRecord {
  readonly sphere: readonly [number, number, number, number];
  readonly error: number;
  readonly inputFirst: number;
  readonly inputCount: number;
  readonly flags: number;
}

/** 8-byte GPU-ready topological dispatch level record (`[firstGroup, groupCount]`). */
export interface ClusterLodLevelRecord {
  readonly firstGroup: number;
  readonly groupCount: number;
}

/** 32-byte GPU-ready candidate cluster record. */
export interface ClusterLodClusterRecord {
  readonly producer: number;
  readonly consumer: number;
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface ClusterLodAsset {
  readonly header: ClusterLodBinHeader;
  readonly groups: readonly ClusterLodGroupRecord[];
  readonly levels: readonly ClusterLodLevelRecord[];
  readonly clusters: readonly ClusterLodClusterRecord[];
  readonly inputs: Uint32Array;
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array;
  readonly fallbackIndices: Uint32Array;
  /** Little-endian GPU-ready raw byte views matching Section 07 table strides. */
  readonly groupsBytes: Uint8Array;
  readonly levelsBytes: Uint8Array;
  readonly clustersBytes: Uint8Array;
  readonly rasterBoundsBytes?: Uint8Array | undefined;
  readonly inputsBytes: Uint8Array;
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
  readonly clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[];
}

export interface ClusterLodEncodeInput {
  readonly flags?: number;
  readonly attributeMask?: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly sourceGeometryDigest: string;
  readonly builderConfigDigest: string;
  readonly boundsSphere: readonly [number, number, number, number];
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly groups: readonly ClusterLodGroupRecord[];
  readonly levels: readonly ClusterLodLevelRecord[];
  readonly clusters: readonly ClusterLodClusterRecord[];
  readonly inputs: Uint32Array | readonly number[];
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array | readonly number[];
  readonly fallbackIndices: Uint32Array | readonly number[];
  readonly materialSlots?: readonly number[] | undefined;
  readonly fallbackSubmeshes?: readonly ClusterLodFallbackSubmesh[] | undefined;
  readonly clusterMaterialRanges?: readonly (readonly ClusterLodMaterialRange[])[] | undefined;
  readonly forceVersion2?: boolean | undefined;
}

export type ClusterLodValidationErrorCode =
  | 'cluster-lod-header-truncated'
  | 'cluster-lod-magic-mismatch'
  | 'cluster-lod-version-unsupported'
  | 'cluster-lod-header-invalid'
  | 'cluster-lod-section-out-of-bounds'
  | 'cluster-lod-section-overlap'
  | 'cluster-lod-non-finite-value'
  | 'cluster-lod-index-out-of-range'
  | 'cluster-lod-bounds-violation'
  | 'cluster-lod-level-partition-invalid'
  | 'cluster-lod-duplicate-input-consumption'
  | 'cluster-lod-bidirectional-link-mismatch'
  | 'cluster-lod-topological-order-violation'
  | 'cluster-lod-non-monotonic-error'
  | 'cluster-lod-non-decreasing-faces'
  | 'cluster-lod-index-sum-overflow'
  | 'cluster-lod-invalid-material-range';

export interface ClusterLodValidationError {
  readonly code: ClusterLodValidationErrorCode;
  readonly subject: 'cluster-lod-bin';
  readonly sourceKey: string;
  readonly expected: string;
  readonly actual: string;
}

export interface ClusterLodValidateOptions {
  readonly sourceKey?: string;
  /** Verify every referenced vertex lies within its cluster visibility sphere. Default true. */
  readonly verifyVertexBounds?: boolean;
}

export interface ClusterLodValidationSummary {
  readonly clusterCount: number;
  readonly groupCount: number;
  readonly levelCount: number;
  readonly finestTriangleCount: number;
  readonly coarsestTriangleCount: number;
  readonly totalHierarchyIndexCount: number;
}

function makeValidationError(
  code: ClusterLodValidationErrorCode,
  sourceKey: string,
  expected: string,
  actual: string,
): Result<never, ClusterLodValidationError> {
  return err({ code, subject: 'cluster-lod-bin', sourceKey, expected, actual });
}

function alignUp16(offset: number): number {
  return (offset + 15) & ~15;
}

function isFiniteNonNeg(v: number): boolean {
  return Number.isFinite(v) && v >= 0;
}

function isSafeU32(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= MAX_U32;
}

function encodeDigestSlot(digest: string): Uint8Array {
  const slot = new Uint8Array(CLUSTER_LOD_DIGEST_BYTES);
  const encoded = new TextEncoder().encode(digest);
  slot.set(encoded.subarray(0, CLUSTER_LOD_DIGEST_BYTES));
  return slot;
}

function decodeDigestSlot(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function safeByteProduct(count: number, stride: number): number | undefined {
  if (!isSafeU32(count) || !isSafeU32(stride)) return undefined;
  const prod = count * stride;
  if (!Number.isSafeInteger(prod) || prod < 0 || prod > MAX_SAFE_SECTION_BYTES) return undefined;
  return prod;
}

const SECTION_NAMES = [
  'groups',
  'levels',
  'clusters',
  'inputs',
  'vertices',
  'indices',
  'fallbackIndices',
] as const;

function readHeaderSections(view: DataView, version: number): ClusterLodSectionDirectory {
  const readSpan = (off: number): ClusterLodSectionSpan => ({
    byteOffset: view.getUint32(off, true),
    byteLength: view.getUint32(off + 4, true),
  });
  return {
    ...((view.getUint32(8, true) & CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS) !== 0
      ? {
          rasterBounds: {
            byteOffset: CLUSTER_LOD_BIN_HEADER_BYTES,
            byteLength: view.getUint32(24, true) * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES,
          },
        }
      : {}),
    groups: readSpan(232),
    levels: readSpan(240),
    clusters: readSpan(248),
    inputs: readSpan(256),
    vertices: readSpan(264),
    indices: readSpan(272),
    fallbackIndices: readSpan(280),
    ...(version === CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL ? { materials: readSpan(288) } : {}),
  };
}

function validateHeaderScalars(
  header: ClusterLodBinHeader,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const { vertexStrideBytes, vertexCount, indexCount, clusterCount, fallbackIndexCount } = header;
  if (vertexStrideBytes < 12 || vertexStrideBytes > 256 || vertexStrideBytes % 4 !== 0) {
    return makeValidationError(
      'cluster-lod-header-invalid',
      sourceKey,
      '4-byte aligned vertexStrideBytes in [12, 256]',
      String(vertexStrideBytes),
    );
  }
  if (vertexCount < 3 || clusterCount < 1 || indexCount < 3 || indexCount % 3 !== 0) {
    return makeValidationError(
      'cluster-lod-header-invalid',
      sourceKey,
      'vertexCount >= 3, clusterCount >= 1, and indexCount multiple of 3',
      `verts=${vertexCount}, clusters=${clusterCount}, indices=${indexCount}`,
    );
  }
  if (fallbackIndexCount < 3 || fallbackIndexCount % 3 !== 0) {
    return makeValidationError(
      'cluster-lod-header-invalid',
      sourceKey,
      'fallbackIndexCount >= 3 and multiple of 3',
      String(fallbackIndexCount),
    );
  }
  if (!header.sourceGeometryDigest.trim() || !header.builderConfigDigest.trim()) {
    return makeValidationError(
      'cluster-lod-header-invalid',
      sourceKey,
      'non-empty sourceGeometryDigest and builderConfigDigest',
      'empty digest string',
    );
  }
  return validateHeaderBounds(header, sourceKey);
}

function validateHeaderBounds(
  header: ClusterLodBinHeader,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const [sx, sy, sz, sr] = header.boundsSphere;
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) || !isFiniteNonNeg(sr)) {
    return makeValidationError(
      'cluster-lod-non-finite-value',
      sourceKey,
      'finite header boundsSphere with radius >= 0',
      JSON.stringify(header.boundsSphere),
    );
  }
  for (let axis = 0; axis < 3; axis++) {
    const lo = header.boundsMin[axis] ?? Number.NaN;
    const hi = header.boundsMax[axis] ?? Number.NaN;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
      return makeValidationError(
        'cluster-lod-header-invalid',
        sourceKey,
        'finite boundsMin <= boundsMax on every axis',
        `axis ${axis}: [${lo}, ${hi}]`,
      );
    }
  }
  return ok(undefined);
}

function validateSectionSpans(
  header: ClusterLodBinHeader,
  totalByteLength: number,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const expectedLengths: Readonly<Record<(typeof SECTION_NAMES)[number], number | undefined>> = {
    groups: safeByteProduct(header.groupCount, CLUSTER_LOD_GROUP_STRIDE_BYTES),
    levels: safeByteProduct(header.levelCount, CLUSTER_LOD_LEVEL_STRIDE_BYTES),
    clusters: safeByteProduct(header.clusterCount, CLUSTER_LOD_CLUSTER_STRIDE_BYTES),
    inputs: safeByteProduct(header.inputCount, CLUSTER_LOD_INPUT_STRIDE_BYTES),
    vertices: safeByteProduct(header.vertexCount, header.vertexStrideBytes),
    indices: safeByteProduct(header.indexCount, 4),
    fallbackIndices: safeByteProduct(header.fallbackIndexCount, 4),
  };

  const activeSpans: { name: string; start: number; end: number }[] = [];
  const raster = header.sections.rasterBounds;
  if (raster !== undefined) {
    const end = raster.byteOffset + raster.byteLength;
    if (
      end > totalByteLength ||
      raster.byteLength !==
        safeByteProduct(header.clusterCount, CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES)
    ) {
      return makeValidationError(
        'cluster-lod-section-out-of-bounds',
        sourceKey,
        'complete raster bounds within the package',
        String(end),
      );
    }
    activeSpans.push({ name: 'rasterBounds', start: raster.byteOffset, end });
  }
  for (const name of SECTION_NAMES) {
    const expectedLen = expectedLengths[name];
    const span = header.sections[name];
    if (expectedLen === undefined || span.byteLength !== expectedLen) {
      return makeValidationError(
        'cluster-lod-section-out-of-bounds',
        sourceKey,
        `section '${name}' byteLength === ${String(expectedLen)}`,
        String(span.byteLength),
      );
    }
    if (span.byteOffset < CLUSTER_LOD_BIN_HEADER_BYTES || span.byteOffset % 4 !== 0) {
      return makeValidationError(
        'cluster-lod-section-out-of-bounds',
        sourceKey,
        `4-byte aligned section '${name}' byteOffset >= ${CLUSTER_LOD_BIN_HEADER_BYTES}`,
        String(span.byteOffset),
      );
    }
    const end = span.byteOffset + span.byteLength;
    if (!Number.isSafeInteger(end) || end > totalByteLength) {
      return makeValidationError(
        'cluster-lod-section-out-of-bounds',
        sourceKey,
        `section '${name}' within buffer length ${totalByteLength}`,
        `[${span.byteOffset}, ${end})`,
      );
    }
    if (span.byteLength > 0) activeSpans.push({ name, start: span.byteOffset, end });
  }

  if (header.version === CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL) {
    const matCheck = validateV2MaterialSectionSpan(header, totalByteLength, sourceKey, activeSpans);
    if (!matCheck.ok) return matCheck;
  }

  return checkNonOverlappingSectionSpans(activeSpans, sourceKey);
}

function validateV2MaterialSectionSpan(
  header: ClusterLodBinHeader,
  totalByteLength: number,
  sourceKey: string,
  activeSpans: { name: string; start: number; end: number }[],
): Result<void, ClusterLodValidationError> {
  const matSpan = header.sections.materials;
  const expectedMatLen = expectedMaterialSectionByteLength(
    header.materialSectionCount ?? 0,
    header.clusterCount,
    header.materialRangeCount ?? 0,
  );
  if (
    matSpan === undefined ||
    expectedMatLen === undefined ||
    matSpan.byteLength !== expectedMatLen
  ) {
    return makeValidationError(
      'cluster-lod-invalid-material-range',
      sourceKey,
      `section 'materials' byteLength === ${String(expectedMatLen)}`,
      String(matSpan?.byteLength),
    );
  }
  const end = matSpan.byteOffset + matSpan.byteLength;
  if (
    matSpan.byteOffset < CLUSTER_LOD_BIN_HEADER_BYTES ||
    matSpan.byteOffset % 4 !== 0 ||
    end > totalByteLength
  ) {
    return makeValidationError(
      'cluster-lod-section-out-of-bounds',
      sourceKey,
      `4-byte aligned section 'materials' within buffer length ${totalByteLength}`,
      `[${matSpan.byteOffset}, ${end})`,
    );
  }
  if (matSpan.byteLength > 0) {
    activeSpans.push({ name: 'materials', start: matSpan.byteOffset, end });
  }
  return ok(undefined);
}

function checkNonOverlappingSectionSpans(
  activeSpans: { name: string; start: number; end: number }[],
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  activeSpans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < activeSpans.length; i++) {
    const prev = activeSpans[i - 1];
    const curr = activeSpans[i];
    if (prev !== undefined && curr !== undefined && curr.start < prev.end) {
      return makeValidationError(
        'cluster-lod-section-overlap',
        sourceKey,
        'non-overlapping binary sections',
        `'${prev.name}' [${prev.start}, ${prev.end}) overlaps '${curr.name}' [${curr.start}, ${curr.end})`,
      );
    }
  }
  return ok(undefined);
}

/** Decodes and validates the 304-byte `ClusterLodBin v1` header without reading payload tables. */
export function decodeClusterLodHeader(
  bytes: Uint8Array,
  sourceKey = '<cluster-lod-bin>',
): Result<ClusterLodBinHeader, ClusterLodValidationError> {
  if (bytes.byteLength < CLUSTER_LOD_BIN_HEADER_BYTES) {
    return makeValidationError(
      'cluster-lod-header-truncated',
      sourceKey,
      `at least ${CLUSTER_LOD_BIN_HEADER_BYTES} bytes`,
      `${bytes.byteLength} bytes`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== CLUSTER_LOD_BIN_MAGIC) {
    return makeValidationError(
      'cluster-lod-magic-mismatch',
      sourceKey,
      `0x${CLUSTER_LOD_BIN_MAGIC.toString(16)}`,
      `0x${magic.toString(16)}`,
    );
  }
  const version = view.getUint32(4, true);
  if (version !== CLUSTER_LOD_BIN_VERSION && version !== CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL) {
    return makeValidationError(
      'cluster-lod-version-unsupported',
      sourceKey,
      `version ${CLUSTER_LOD_BIN_VERSION} or ${CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL}`,
      `version ${version}`,
    );
  }
  if (version === CLUSTER_LOD_BIN_VERSION) {
    for (let off = 288; off < 304; off += 4) {
      if (view.getUint32(off, true) !== 0) {
        return makeValidationError(
          'cluster-lod-header-invalid',
          sourceKey,
          'reserved header bytes [288..304) === 0',
          `non-zero word at byte ${off}`,
        );
      }
    }
  }

  const header: ClusterLodBinHeader = {
    magic: CLUSTER_LOD_BIN_MAGIC,
    version,
    flags: view.getUint32(8, true),
    vertexStrideBytes: view.getUint32(12, true),
    vertexCount: view.getUint32(16, true),
    indexCount: view.getUint32(20, true),
    clusterCount: view.getUint32(24, true),
    groupCount: view.getUint32(28, true),
    levelCount: view.getUint32(32, true),
    inputCount: view.getUint32(36, true),
    fallbackIndexCount: view.getUint32(40, true),
    attributeMask: view.getUint32(44, true),
    ...(version === CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL
      ? {
          materialSectionCount: view.getUint32(296, true),
          materialRangeCount: view.getUint32(300, true),
        }
      : {
          materialSectionCount: 1,
          materialRangeCount: view.getUint32(24, true),
        }),
    sourceGeometryDigest: decodeDigestSlot(bytes.subarray(48, 120)),
    builderConfigDigest: decodeDigestSlot(bytes.subarray(120, 192)),
    boundsSphere: [
      view.getFloat32(192, true),
      view.getFloat32(196, true),
      view.getFloat32(200, true),
      view.getFloat32(204, true),
    ],
    boundsMin: [view.getFloat32(208, true), view.getFloat32(212, true), view.getFloat32(216, true)],
    boundsMax: [view.getFloat32(220, true), view.getFloat32(224, true), view.getFloat32(228, true)],
    sections: readHeaderSections(view, version),
  };

  const scalarRes = validateHeaderScalars(header, sourceKey);
  if (!scalarRes.ok) return scalarRes;
  const spanRes = validateSectionSpans(header, bytes.byteLength, sourceKey);
  if (!spanRes.ok) return spanRes;
  return ok(header);
}

function readU32Table(bytes: Uint8Array, span: ClusterLodSectionSpan): Uint32Array {
  const count = span.byteLength >>> 2;
  const out = new Uint32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset + span.byteOffset, span.byteLength);
  for (let i = 0; i < count; i++) out[i] = view.getUint32(i * 4, true);
  return out;
}

function decodeGroupsTable(
  bytes: Uint8Array,
  span: ClusterLodSectionSpan,
): ClusterLodGroupRecord[] {
  const count = span.byteLength / CLUSTER_LOD_GROUP_STRIDE_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset + span.byteOffset, span.byteLength);
  const out: ClusterLodGroupRecord[] = [];
  for (let i = 0; i < count; i++) {
    const base = i * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    out.push({
      sphere: [
        view.getFloat32(base, true),
        view.getFloat32(base + 4, true),
        view.getFloat32(base + 8, true),
        view.getFloat32(base + 12, true),
      ],
      error: view.getFloat32(base + 16, true),
      inputFirst: view.getUint32(base + 20, true),
      inputCount: view.getUint32(base + 24, true),
      flags: view.getUint32(base + 28, true),
    });
  }
  return out;
}

function decodeLevelsTable(
  bytes: Uint8Array,
  span: ClusterLodSectionSpan,
): ClusterLodLevelRecord[] {
  const count = span.byteLength / CLUSTER_LOD_LEVEL_STRIDE_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset + span.byteOffset, span.byteLength);
  const out: ClusterLodLevelRecord[] = [];
  for (let i = 0; i < count; i++) {
    const base = i * CLUSTER_LOD_LEVEL_STRIDE_BYTES;
    out.push({
      firstGroup: view.getUint32(base, true),
      groupCount: view.getUint32(base + 4, true),
    });
  }
  return out;
}

function decodeClustersTable(
  bytes: Uint8Array,
  span: ClusterLodSectionSpan,
): ClusterLodClusterRecord[] {
  const count = span.byteLength / CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset + span.byteOffset, span.byteLength);
  const out: ClusterLodClusterRecord[] = [];
  for (let i = 0; i < count; i++) {
    const base = i * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    out.push({
      producer: view.getUint32(base, true),
      consumer: view.getUint32(base + 4, true),
      firstIndex: view.getUint32(base + 8, true),
      indexCount: view.getUint32(base + 12, true),
      bounds: [
        view.getFloat32(base + 16, true),
        view.getFloat32(base + 20, true),
        view.getFloat32(base + 24, true),
        view.getFloat32(base + 28, true),
      ],
    });
  }
  return out;
}

function validateGeometryBuffers(
  asset: ClusterLodAsset,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const { vertexCount, vertexStrideBytes } = asset.header;
  if (asset.vertexBytes.byteLength !== vertexCount * vertexStrideBytes) {
    return makeValidationError(
      'cluster-lod-section-out-of-bounds',
      sourceKey,
      `vertexBytes length === ${vertexCount * vertexStrideBytes}`,
      String(asset.vertexBytes.byteLength),
    );
  }
  const vView = new DataView(
    asset.vertexBytes.buffer,
    asset.vertexBytes.byteOffset,
    asset.vertexBytes.byteLength,
  );
  for (let v = 0; v < vertexCount; v++) {
    const off = v * vertexStrideBytes;
    const px = vView.getFloat32(off, true);
    const py = vView.getFloat32(off + 4, true);
    const pz = vView.getFloat32(off + 8, true);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
      return makeValidationError(
        'cluster-lod-non-finite-value',
        sourceKey,
        'finite vertex xyz coordinates',
        `vertex ${v}: [${px}, ${py}, ${pz}]`,
      );
    }
  }
  for (let i = 0; i < asset.indices.length; i++) {
    const idx = asset.indices[i] as number;
    if (!isSafeU32(idx) || idx >= vertexCount) {
      return makeValidationError(
        'cluster-lod-index-out-of-range',
        sourceKey,
        `hierarchy index < ${vertexCount}`,
        `indices[${i}] = ${idx}`,
      );
    }
  }
  for (let i = 0; i < asset.fallbackIndices.length; i++) {
    const idx = asset.fallbackIndices[i] as number;
    if (!isSafeU32(idx) || idx >= vertexCount) {
      return makeValidationError(
        'cluster-lod-index-out-of-range',
        sourceKey,
        `fallback index < ${vertexCount}`,
        `fallbackIndices[${i}] = ${idx}`,
      );
    }
  }
  return ok(undefined);
}

function validateLevelsPartition(
  asset: ClusterLodAsset,
  sourceKey: string,
): Result<Int32Array, ClusterLodValidationError> {
  const groupCount = asset.groups.length;
  const levelCount = asset.levels.length;
  const groupLevel = new Int32Array(groupCount).fill(-1);
  if (groupCount === 0) {
    if (levelCount !== 0 || asset.inputs.length !== 0) {
      return makeValidationError(
        'cluster-lod-level-partition-invalid',
        sourceKey,
        'levelCount === 0 and inputCount === 0 when groupCount === 0',
        `levels=${levelCount}, inputs=${asset.inputs.length}`,
      );
    }
    return ok(groupLevel);
  }
  if (levelCount < 1) {
    return makeValidationError(
      'cluster-lod-level-partition-invalid',
      sourceKey,
      'levelCount >= 1 when groupCount > 0',
      '0',
    );
  }
  let cursor = 0;
  for (let l = 0; l < levelCount; l++) {
    const lvl = asset.levels[l] as ClusterLodLevelRecord;
    if (lvl.firstGroup !== cursor || lvl.groupCount < 1 || cursor + lvl.groupCount > groupCount) {
      return makeValidationError(
        'cluster-lod-level-partition-invalid',
        sourceKey,
        `contiguous non-empty level ${l} starting at group ${cursor}`,
        `firstGroup=${lvl.firstGroup}, groupCount=${lvl.groupCount}`,
      );
    }
    for (let g = cursor; g < cursor + lvl.groupCount; g++) groupLevel[g] = l;
    cursor += lvl.groupCount;
  }
  if (cursor !== groupCount) {
    return makeValidationError(
      'cluster-lod-level-partition-invalid',
      sourceKey,
      `levels cover all ${groupCount} groups`,
      `covered ${cursor}`,
    );
  }
  return ok(groupLevel);
}

function validateGroupsAndInputs(
  asset: ClusterLodAsset,
  groupLevel: Int32Array,
  sourceKey: string,
): Result<Uint8Array, ClusterLodValidationError> {
  const clusterCount = asset.clusters.length;
  const consumedByInput = new Uint8Array(clusterCount);

  for (let g = 0; g < asset.groups.length; g++) {
    const grp = asset.groups[g] as ClusterLodGroupRecord;
    const [sx, sy, sz, sr] = grp.sphere;
    if (
      !Number.isFinite(sx) ||
      !Number.isFinite(sy) ||
      !Number.isFinite(sz) ||
      !isFiniteNonNeg(sr) ||
      !isFiniteNonNeg(grp.error)
    ) {
      return makeValidationError(
        'cluster-lod-non-finite-value',
        sourceKey,
        'finite non-negative group sphere radius and error',
        `group ${g}: r=${sr}, error=${grp.error}`,
      );
    }
    const expectedLevel = groupLevel[g] ?? -1;
    if (unpackClusterLodGroupLevel(grp.flags) !== expectedLevel) {
      return makeValidationError(
        'cluster-lod-level-partition-invalid',
        sourceKey,
        `group ${g} flags low-16 lodLevel === ${expectedLevel}`,
        String(unpackClusterLodGroupLevel(grp.flags)),
      );
    }
    if (grp.inputCount < 1 || grp.inputFirst + grp.inputCount > asset.inputs.length) {
      return makeValidationError(
        'cluster-lod-section-out-of-bounds',
        sourceKey,
        `valid non-empty input range for group ${g}`,
        `[${grp.inputFirst}, ${grp.inputFirst + grp.inputCount}) of ${asset.inputs.length}`,
      );
    }
    const slotG = g + 1;
    const res = validateGroupInputMembers(
      asset,
      g,
      slotG,
      expectedLevel,
      groupLevel,
      consumedByInput,
      sourceKey,
    );
    if (!res.ok) return res;
  }
  return ok(consumedByInput);
}

function validateGroupInputMembers(
  asset: ClusterLodAsset,
  groupIdx: number,
  slotG: number,
  levelG: number,
  groupLevel: Int32Array,
  consumedByInput: Uint8Array,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const grp = asset.groups[groupIdx] as ClusterLodGroupRecord;
  for (let k = 0; k < grp.inputCount; k++) {
    const cIdx = asset.inputs[grp.inputFirst + k] as number;
    if (!isSafeU32(cIdx) || cIdx >= asset.clusters.length) {
      return makeValidationError(
        'cluster-lod-index-out-of-range',
        sourceKey,
        `input cluster index < ${asset.clusters.length}`,
        String(cIdx),
      );
    }
    if (consumedByInput[cIdx] !== 0) {
      return makeValidationError(
        'cluster-lod-duplicate-input-consumption',
        sourceKey,
        `cluster ${cIdx} consumed at most once`,
        `re-consumed in group ${groupIdx}`,
      );
    }
    consumedByInput[cIdx] = 1;
    const cl = asset.clusters[cIdx] as ClusterLodClusterRecord;
    if (cl.consumer !== slotG) {
      return makeValidationError(
        'cluster-lod-bidirectional-link-mismatch',
        sourceKey,
        `cluster ${cIdx}.consumer === ${slotG}`,
        String(cl.consumer),
      );
    }
    if (cl.producer > 0) {
      const prodG = cl.producer - 1;
      if (prodG >= asset.groups.length || (groupLevel[prodG] ?? levelG) >= levelG) {
        return makeValidationError(
          'cluster-lod-topological-order-violation',
          sourceKey,
          `producer group ${prodG} at level < ${levelG}`,
          `producerLevel=${groupLevel[prodG]}`,
        );
      }
      const prodErr = (asset.groups[prodG] as ClusterLodGroupRecord).error;
      if (grp.error + 1e-6 < prodErr) {
        return makeValidationError(
          'cluster-lod-non-monotonic-error',
          sourceKey,
          `group ${groupIdx} error (${grp.error}) >= child producer error (${prodErr})`,
          `${grp.error} < ${prodErr}`,
        );
      }
    }
  }
  return ok(undefined);
}

function verifyClusterVertexEnclosure(
  asset: ClusterLodAsset,
  clusterIdx: number,
  cluster: ClusterLodClusterRecord,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const [bx, by, bz, br] = cluster.bounds;
  const tol = 1e-3 * Math.max(1, br);
  const maxDistSq = (br + tol) * (br + tol);
  const stride = asset.header.vertexStrideBytes;
  const vView = new DataView(
    asset.vertexBytes.buffer,
    asset.vertexBytes.byteOffset,
    asset.vertexBytes.byteLength,
  );
  for (let i = 0; i < cluster.indexCount; i++) {
    const vIdx = asset.indices[cluster.firstIndex + i] as number;
    const off = vIdx * stride;
    const dx = vView.getFloat32(off, true) - bx;
    const dy = vView.getFloat32(off + 4, true) - by;
    const dz = vView.getFloat32(off + 8, true) - bz;
    if (dx * dx + dy * dy + dz * dz > maxDistSq) {
      return makeValidationError(
        'cluster-lod-bounds-violation',
        sourceKey,
        `cluster ${clusterIdx} visibility sphere encloses all referenced vertices`,
        `vertex ${vIdx} dist=${Math.hypot(dx, dy, dz).toFixed(5)} > radius=${br.toFixed(5)}`,
      );
    }
  }
  return ok(undefined);
}

function isFiniteSphere4(bounds: readonly [number, number, number, number]): boolean {
  const [bx, by, bz, br] = bounds;
  if (!Number.isFinite(bx) || !Number.isFinite(by)) return false;
  return Number.isFinite(bz) && isFiniteNonNeg(br);
}

function validateSingleClusterRecord(
  asset: ClusterLodAsset,
  clusterIdx: number,
  cl: ClusterLodClusterRecord,
  consumedFlag: number,
  verifyVertexBounds: boolean,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  const groupCount = asset.groups.length;
  const beyondRoot = clusterLodBeyondRootSentinel(groupCount);
  if (!isFiniteSphere4(cl.bounds)) {
    return makeValidationError(
      'cluster-lod-non-finite-value',
      sourceKey,
      'finite cluster visibility sphere with radius >= 0',
      `cluster ${clusterIdx}: ${JSON.stringify(cl.bounds)}`,
    );
  }
  const endIndex = cl.firstIndex + cl.indexCount;
  if (cl.indexCount < 3 || cl.indexCount % 3 !== 0 || endIndex > asset.indices.length) {
    return makeValidationError(
      'cluster-lod-index-out-of-range',
      sourceKey,
      `valid triangle index slice inside [0, ${asset.indices.length})`,
      `cluster ${clusterIdx}: [${cl.firstIndex}, ${endIndex})`,
    );
  }
  const linkValid =
    cl.producer <= groupCount &&
    cl.consumer >= 1 &&
    cl.consumer <= beyondRoot &&
    (cl.consumer <= groupCount ? consumedFlag === 1 : consumedFlag === 0);
  if (!linkValid) {
    return makeValidationError(
      'cluster-lod-bidirectional-link-mismatch',
      sourceKey,
      `consistent producer/consumer links for cluster ${clusterIdx}`,
      `producer=${cl.producer}, consumer=${cl.consumer}, consumed=${consumedFlag}`,
    );
  }
  return verifyVertexBounds
    ? verifyClusterVertexEnclosure(asset, clusterIdx, cl, sourceKey)
    : ok(undefined);
}

function validateGroupFaceReduction(
  groupCount: number,
  groupOutputClusters: Uint32Array,
  groupInputIndices: Float64Array,
  groupOutputIndices: Float64Array,
  sourceKey: string,
): Result<void, ClusterLodValidationError> {
  for (let g = 0; g < groupCount; g++) {
    const outClusters = groupOutputClusters[g] as number;
    const inIdx = groupInputIndices[g] as number;
    const outIdx = groupOutputIndices[g] as number;
    if (outClusters < 1 || outIdx >= inIdx) {
      return makeValidationError(
        'cluster-lod-non-decreasing-faces',
        sourceKey,
        `group ${g} produces >= 1 cluster and strictly reduces faces (${outIdx} < ${inIdx})`,
        `outClusters=${outClusters}, outIndices=${outIdx}, inIndices=${inIdx}`,
      );
    }
  }
  return ok(undefined);
}

function validateClustersAndReplacementProgress(
  asset: ClusterLodAsset,
  consumedByInput: Uint8Array,
  verifyVertexBounds: boolean,
  sourceKey: string,
): Result<ClusterLodValidationSummary, ClusterLodValidationError> {
  const groupCount = asset.groups.length;
  const beyondRoot = clusterLodBeyondRootSentinel(groupCount);
  const groupInputIndices = new Float64Array(groupCount);
  const groupOutputIndices = new Float64Array(groupCount);
  const groupOutputClusters = new Uint32Array(groupCount);

  let totalIndexSum = 0;
  let finestIndices = 0;
  let coarsestIndices = 0;

  for (let c = 0; c < asset.clusters.length; c++) {
    const cl = asset.clusters[c] as ClusterLodClusterRecord;
    const recRes = validateSingleClusterRecord(
      asset,
      c,
      cl,
      consumedByInput[c] as number,
      verifyVertexBounds,
      sourceKey,
    );
    if (!recRes.ok) return recRes;

    totalIndexSum += cl.indexCount;
    if (totalIndexSum > MAX_U32) {
      return makeValidationError(
        'cluster-lod-index-sum-overflow',
        sourceKey,
        `sum of cluster indexCount <= ${MAX_U32}`,
        String(totalIndexSum),
      );
    }
    if (cl.producer === CLUSTER_LOD_FINEST_SENTINEL) finestIndices += cl.indexCount;
    if (cl.consumer === beyondRoot) coarsestIndices += cl.indexCount;
    if (cl.producer > 0) {
      groupOutputIndices[cl.producer - 1] =
        (groupOutputIndices[cl.producer - 1] as number) + cl.indexCount;
      groupOutputClusters[cl.producer - 1] = (groupOutputClusters[cl.producer - 1] as number) + 1;
    }
    if (cl.consumer <= groupCount) {
      groupInputIndices[cl.consumer - 1] =
        (groupInputIndices[cl.consumer - 1] as number) + cl.indexCount;
    }
  }

  const redRes = validateGroupFaceReduction(
    groupCount,
    groupOutputClusters,
    groupInputIndices,
    groupOutputIndices,
    sourceKey,
  );
  if (!redRes.ok) return redRes;

  return ok({
    clusterCount: asset.clusters.length,
    groupCount,
    levelCount: asset.levels.length,
    finestTriangleCount: finestIndices / 3,
    coarsestTriangleCount: coarsestIndices / 3,
    totalHierarchyIndexCount: totalIndexSum,
  });
}

function validateClusterLodTables(
  asset: ClusterLodAsset,
  options: ClusterLodValidateOptions = {},
): Result<ClusterLodValidationSummary, ClusterLodValidationError> {
  const sourceKey = options.sourceKey ?? '<cluster-lod-asset>';
  const scalarRes = validateHeaderScalars(asset.header, sourceKey);
  if (!scalarRes.ok) return scalarRes;
  if (
    asset.groups.length !== asset.header.groupCount ||
    asset.levels.length !== asset.header.levelCount ||
    asset.clusters.length !== asset.header.clusterCount ||
    asset.inputs.length !== asset.header.inputCount ||
    asset.indices.length !== asset.header.indexCount ||
    asset.fallbackIndices.length !== asset.header.fallbackIndexCount
  ) {
    return makeValidationError(
      'cluster-lod-header-invalid',
      sourceKey,
      'decoded table lengths match header counts',
      'count mismatch between header and tables',
    );
  }
  const geomRes = validateGeometryBuffers(asset, sourceKey);
  if (!geomRes.ok) return geomRes;
  const levelRes = validateLevelsPartition(asset, sourceKey);
  if (!levelRes.ok) return levelRes;
  const inputRes = validateGroupsAndInputs(asset, levelRes.value, sourceKey);
  if (!inputRes.ok) return inputRes;
  const matRes = validateClusterLodMaterialTables({
    materialSlots: asset.materialSlots,
    fallbackSubmeshes: asset.fallbackSubmeshes,
    clusterMaterialRanges: asset.clusterMaterialRanges,
    clusterIndexCounts: asset.clusters.map((c) => c.indexCount),
    fallbackIndexCount: asset.fallbackIndices.length,
  });
  if (!matRes.ok) {
    return makeValidationError(
      'cluster-lod-invalid-material-range',
      sourceKey,
      'exhaustive non-overlapping cluster materialRanges and fallbackSubmeshes',
      matRes.error,
    );
  }
  return validateClustersAndReplacementProgress(
    asset,
    inputRes.value,
    options.verifyVertexBounds !== false,
    sourceKey,
  );
}

/** Validates topology before accessing any triangle, including when sphere checks are disabled. */
export function validateClusterLodAsset(
  asset: ClusterLodAsset,
  options: ClusterLodValidateOptions = {},
): Result<ClusterLodValidationSummary, ClusterLodValidationError> {
  const valid = validateClusterLodTables(asset, options);
  if (!valid.ok) return valid;
  const sourceKey = options.sourceKey ?? '<cluster-lod-asset>';
  const expected =
    (asset.header.flags & CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS) !== 0
      ? asset.header.clusterCount * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES
      : undefined;
  const bytes = asset.rasterBoundsBytes;
  if (
    bytes?.byteLength !== expected ||
    asset.header.sections.rasterBounds?.byteLength !== expected
  ) {
    return makeValidationError(
      'cluster-lod-section-out-of-bounds',
      sourceKey,
      'raster bounds matching header flags and cluster count',
      String(bytes?.byteLength),
    );
  }
  if (bytes !== undefined) {
    const invalid = processRasterBounds(asset, bytes, 'verify');
    if (invalid !== undefined)
      return makeValidationError(
        'cluster-lod-bounds-violation',
        sourceKey,
        'raster bounds matching the indexed cluster',
        String(invalid),
      );
  }
  return valid;
}

/** Decodes and strictly validates a static FXCL payload into GPU-ready views. */
export function decodeClusterLodBin(
  bytes: Uint8Array,
  options: ClusterLodValidateOptions = {},
): Result<ClusterLodAsset, ClusterLodValidationError> {
  const sourceKey = options.sourceKey ?? '<cluster-lod-bin>';
  const headerRes = decodeClusterLodHeader(bytes, sourceKey);
  if (!headerRes.ok) return headerRes;
  const header = headerRes.value;
  const { sections } = header;

  const sliceSection = (span: ClusterLodSectionSpan) =>
    bytes.subarray(span.byteOffset, span.byteOffset + span.byteLength);

  const decodedClusters = decodeClustersTable(bytes, sections.clusters);
  let matTables: ClusterLodMaterialTables;
  if (
    header.version === CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL &&
    sections.materials !== undefined
  ) {
    const matRes = decodeClusterLodMaterialSectionBytes({
      bytes,
      byteOffset: sections.materials.byteOffset,
      byteLength: sections.materials.byteLength,
      materialSectionCount: header.materialSectionCount ?? 0,
      materialRangeCount: header.materialRangeCount ?? 0,
      clusterIndexCounts: decodedClusters.map((c) => c.indexCount),
      fallbackIndexCount: header.fallbackIndexCount,
    });
    if (!matRes.ok) {
      return makeValidationError(
        'cluster-lod-invalid-material-range',
        sourceKey,
        'valid v2 material section',
        matRes.error,
      );
    }
    matTables = matRes.value;
  } else {
    matTables = synthesizeSingleSlotMaterialTables(
      decodedClusters.map((c) => c.indexCount),
      header.fallbackIndexCount,
      0,
    );
  }

  const asset: ClusterLodAsset = {
    header,
    groups: decodeGroupsTable(bytes, sections.groups),
    levels: decodeLevelsTable(bytes, sections.levels),
    clusters: decodedClusters,
    inputs: readU32Table(bytes, sections.inputs),
    vertexBytes: new Uint8Array(sliceSection(sections.vertices)),
    indices: readU32Table(bytes, sections.indices),
    fallbackIndices: readU32Table(bytes, sections.fallbackIndices),
    groupsBytes: new Uint8Array(sliceSection(sections.groups)),
    levelsBytes: new Uint8Array(sliceSection(sections.levels)),
    clustersBytes: new Uint8Array(sliceSection(sections.clusters)),
    ...(sections.rasterBounds
      ? { rasterBoundsBytes: new Uint8Array(sliceSection(sections.rasterBounds)) }
      : {}),
    inputsBytes: new Uint8Array(sliceSection(sections.inputs)),
    materialSlots: matTables.materialSlots,
    fallbackSubmeshes: matTables.fallbackSubmeshes,
    clusterMaterialRanges: matTables.clusterMaterialRanges,
  };

  const valid = validateClusterLodAsset(asset, options);
  if (!valid.ok) return valid;
  return ok(asset);
}

function writeGroupsBytes(groups: readonly ClusterLodGroupRecord[]): Uint8Array {
  const buf = new Uint8Array(groups.length * CLUSTER_LOD_GROUP_STRIDE_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as ClusterLodGroupRecord;
    const base = i * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    view.setFloat32(base, g.sphere[0], true);
    view.setFloat32(base + 4, g.sphere[1], true);
    view.setFloat32(base + 8, g.sphere[2], true);
    view.setFloat32(base + 12, g.sphere[3], true);
    view.setFloat32(base + 16, g.error, true);
    view.setUint32(base + 20, g.inputFirst >>> 0, true);
    view.setUint32(base + 24, g.inputCount >>> 0, true);
    view.setUint32(base + 28, g.flags >>> 0, true);
  }
  return buf;
}

function writeLevelsBytes(levels: readonly ClusterLodLevelRecord[]): Uint8Array {
  const buf = new Uint8Array(levels.length * CLUSTER_LOD_LEVEL_STRIDE_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i] as ClusterLodLevelRecord;
    const base = i * CLUSTER_LOD_LEVEL_STRIDE_BYTES;
    view.setUint32(base, lvl.firstGroup >>> 0, true);
    view.setUint32(base + 4, lvl.groupCount >>> 0, true);
  }
  return buf;
}

function writeClustersBytes(clusters: readonly ClusterLodClusterRecord[]): Uint8Array {
  const buf = new Uint8Array(clusters.length * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i] as ClusterLodClusterRecord;
    const base = i * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    view.setUint32(base, cl.producer >>> 0, true);
    view.setUint32(base + 4, cl.consumer >>> 0, true);
    view.setUint32(base + 8, cl.firstIndex >>> 0, true);
    view.setUint32(base + 12, cl.indexCount >>> 0, true);
    view.setFloat32(base + 16, cl.bounds[0], true);
    view.setFloat32(base + 20, cl.bounds[1], true);
    view.setFloat32(base + 24, cl.bounds[2], true);
    view.setFloat32(base + 28, cl.bounds[3], true);
  }
  return buf;
}

function writeU32Bytes(values: Uint32Array): Uint8Array {
  const buf = new Uint8Array(values.length * 4);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i] as number, true);
  return buf;
}

function reserveRasterBounds(
  input: ClusterLodEncodeInput,
  reserve: (byteLength: number) => ClusterLodSectionSpan,
): Pick<ClusterLodSectionDirectory, 'rasterBounds'> {
  if (((input.flags ?? 0) & CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS) === 0) return {};
  return { rasterBounds: reserve(input.clusters.length * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES) };
}

function createClusterLodOutput(
  asset: ClusterLodAsset,
  totalBytes: number,
  options: ClusterLodValidateOptions,
): Result<Uint8Array, ClusterLodValidationError> {
  const valid = validateClusterLodTables(asset, options);
  if (!valid.ok) return valid;

  const out = new Uint8Array(totalBytes);
  const { sections } = asset.header;
  if (sections.rasterBounds) {
    const { byteOffset, byteLength } = sections.rasterBounds;
    const invalid = processRasterBounds(
      asset,
      out.subarray(byteOffset, byteOffset + byteLength),
      'encode',
    );
    if (invalid !== undefined)
      return makeValidationError(
        'cluster-lod-bounds-violation',
        options.sourceKey ?? '<cluster-lod-encode>',
        'finite raster bounds',
        String(invalid),
      );
  }
  return ok(out);
}

/** Validates and serializes a `ClusterLodAsset` into 16-byte aligned `ClusterLodBin v1` wire bytes. */
export function encodeClusterLodBin(
  input: ClusterLodEncodeInput,
  options: ClusterLodValidateOptions = {},
): Result<Uint8Array, ClusterLodValidationError> {
  const inputsArr =
    input.inputs instanceof Uint32Array ? input.inputs : Uint32Array.from(input.inputs);
  const indicesArr =
    input.indices instanceof Uint32Array ? input.indices : Uint32Array.from(input.indices);
  const fallbackArr =
    input.fallbackIndices instanceof Uint32Array
      ? input.fallbackIndices
      : Uint32Array.from(input.fallbackIndices);

  const groupsBytes = writeGroupsBytes(input.groups);
  const levelsBytes = writeLevelsBytes(input.levels);
  const clustersBytes = writeClustersBytes(input.clusters);
  const inputsBytes = writeU32Bytes(inputsArr);
  const indicesBytes = writeU32Bytes(indicesArr);
  const fallbackBytes = writeU32Bytes(fallbackArr);

  let cursor = CLUSTER_LOD_BIN_HEADER_BYTES;
  const reserve = (len: number): ClusterLodSectionSpan => {
    const start = alignUp16(cursor);
    cursor = start + len;
    return { byteOffset: start, byteLength: len };
  };

  const clusterCounts = input.clusters.map((c) => c.indexCount);
  const resolvedMatTables: ClusterLodMaterialTables =
    input.materialSlots !== undefined &&
    input.fallbackSubmeshes !== undefined &&
    input.clusterMaterialRanges !== undefined
      ? {
          materialSlots: input.materialSlots,
          fallbackSubmeshes: input.fallbackSubmeshes,
          clusterMaterialRanges: input.clusterMaterialRanges,
        }
      : synthesizeSingleSlotMaterialTables(clusterCounts, fallbackArr.length, 0);
  const matValid = validateClusterLodMaterialTables({
    ...resolvedMatTables,
    clusterIndexCounts: clusterCounts,
    fallbackIndexCount: fallbackArr.length,
  });
  if (!matValid.ok) {
    return makeValidationError(
      'cluster-lod-invalid-material-range',
      options.sourceKey ?? '<cluster-lod-encode>',
      'valid materialSlots, fallbackSubmeshes, and clusterMaterialRanges',
      matValid.error,
    );
  }
  const useV2 =
    input.forceVersion2 === true || !isTrivialSingleSlotZeroMaterialTables(resolvedMatTables);
  const encodedMat = useV2 ? encodeClusterLodMaterialSectionBytes(resolvedMatTables) : undefined;

  const sections: ClusterLodSectionDirectory = {
    ...reserveRasterBounds(input, reserve),
    groups: reserve(groupsBytes.byteLength),
    levels: reserve(levelsBytes.byteLength),
    clusters: reserve(clustersBytes.byteLength),
    inputs: reserve(inputsBytes.byteLength),
    vertices: reserve(input.vertexBytes.byteLength),
    indices: reserve(indicesBytes.byteLength),
    fallbackIndices: reserve(fallbackBytes.byteLength),
    ...(encodedMat !== undefined ? { materials: reserve(encodedMat.bytes.byteLength) } : {}),
  };

  const totalBytes = alignUp16(cursor);
  const baseFlags = (input.flags ?? CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK) >>> 0;
  const header: ClusterLodBinHeader = {
    magic: CLUSTER_LOD_BIN_MAGIC,
    version: useV2 ? CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL : CLUSTER_LOD_BIN_VERSION,
    flags: (useV2 ? baseFlags | CLUSTER_LOD_HEADER_FLAG_MULTI_MATERIAL : baseFlags) >>> 0,
    vertexStrideBytes: input.vertexStrideBytes,
    vertexCount: input.vertexCount,
    indexCount: indicesArr.length,
    clusterCount: input.clusters.length,
    groupCount: input.groups.length,
    levelCount: input.levels.length,
    inputCount: inputsArr.length,
    fallbackIndexCount: fallbackArr.length,
    attributeMask: (input.attributeMask ?? 0) >>> 0,
    materialSectionCount: resolvedMatTables.materialSlots.length,
    materialRangeCount: matValid.value,
    sourceGeometryDigest: input.sourceGeometryDigest,
    builderConfigDigest: input.builderConfigDigest,
    boundsSphere: input.boundsSphere,
    boundsMin: input.boundsMin,
    boundsMax: input.boundsMax,
    sections,
  };

  const candidateAsset: ClusterLodAsset = {
    header,
    groups: decodeGroupsTable(groupsBytes, { byteOffset: 0, byteLength: groupsBytes.byteLength }),
    levels: input.levels,
    clusters: decodeClustersTable(clustersBytes, {
      byteOffset: 0,
      byteLength: clustersBytes.byteLength,
    }),
    inputs: inputsArr,
    vertexBytes: input.vertexBytes,
    indices: indicesArr,
    fallbackIndices: fallbackArr,
    groupsBytes,
    levelsBytes,
    clustersBytes,
    inputsBytes,
    materialSlots: resolvedMatTables.materialSlots,
    fallbackSubmeshes: resolvedMatTables.fallbackSubmeshes,
    clusterMaterialRanges: resolvedMatTables.clusterMaterialRanges,
  };

  const output = createClusterLodOutput(candidateAsset, totalBytes, options);
  if (!output.ok) return output;
  const out = output.value;
  const view = new DataView(out.buffer);
  view.setUint32(0, CLUSTER_LOD_BIN_MAGIC, true);
  view.setUint32(4, header.version, true);
  view.setUint32(8, header.flags, true);
  view.setUint32(12, header.vertexStrideBytes, true);
  view.setUint32(16, header.vertexCount, true);
  view.setUint32(20, header.indexCount, true);
  view.setUint32(24, header.clusterCount, true);
  view.setUint32(28, header.groupCount, true);
  view.setUint32(32, header.levelCount, true);
  view.setUint32(36, header.inputCount, true);
  view.setUint32(40, header.fallbackIndexCount, true);
  view.setUint32(44, header.attributeMask, true);
  out.set(encodeDigestSlot(header.sourceGeometryDigest), 48);
  out.set(encodeDigestSlot(header.builderConfigDigest), 120);
  view.setFloat32(192, header.boundsSphere[0], true);
  view.setFloat32(196, header.boundsSphere[1], true);
  view.setFloat32(200, header.boundsSphere[2], true);
  view.setFloat32(204, header.boundsSphere[3], true);
  view.setFloat32(208, header.boundsMin[0], true);
  view.setFloat32(212, header.boundsMin[1], true);
  view.setFloat32(216, header.boundsMin[2], true);
  view.setFloat32(220, header.boundsMax[0], true);
  view.setFloat32(224, header.boundsMax[1], true);
  view.setFloat32(228, header.boundsMax[2], true);

  let secOff = 232;
  for (const name of SECTION_NAMES) {
    view.setUint32(secOff, sections[name].byteOffset, true);
    view.setUint32(secOff + 4, sections[name].byteLength, true);
    secOff += 8;
  }

  out.set(groupsBytes, sections.groups.byteOffset);
  out.set(levelsBytes, sections.levels.byteOffset);
  out.set(clustersBytes, sections.clusters.byteOffset);
  out.set(inputsBytes, sections.inputs.byteOffset);
  out.set(input.vertexBytes, sections.vertices.byteOffset);
  out.set(indicesBytes, sections.indices.byteOffset);
  out.set(fallbackBytes, sections.fallbackIndices.byteOffset);
  if (encodedMat !== undefined && sections.materials !== undefined) {
    view.setUint32(288, sections.materials.byteOffset, true);
    view.setUint32(292, sections.materials.byteLength, true);
    view.setUint32(296, encodedMat.materialSectionCount, true);
    view.setUint32(300, encodedMat.materialRangeCount, true);
    out.set(encodedMat.bytes, sections.materials.byteOffset);
  }
  return output;
}

/**
 * Computes Section 05 base `lodScale = (0.5 * viewportHeightPx * projYScale) / targetErrorPixels`.
 */
export function computeClusterLodScale(
  viewportHeightPx: number,
  projMatrixYScale: number,
  targetErrorPixels = 1.0,
): number {
  const halfHeight = 0.5 * viewportHeightPx * Math.abs(projMatrixYScale);
  return halfHeight / Math.max(1e-6, targetErrorPixels);
}

export interface ClusterLodInstanceTransform {
  /** Positive uniform scale `k`. Default 1. */
  readonly uniformScale?: number;
  /** Optional 4x4 column-major world matrix transforming local sphere centers to world space. */
  readonly worldMatrix?: ArrayLike<number>;
}

export interface ClusterLodViewProjection {
  /** Effective view `lodScale` (`F / targetErrorPixels`). */
  readonly lodScale: number;
  /** Positive camera near clip plane `n`. Default 0.1. */
  readonly near?: number;
  /** True for orthographic projections (returns `(1, 1)`). */
  readonly isOrthographic?: boolean;
  /**
   * Optional 4x4 column-major view matrix transforming world positions into right-handed
   * camera space where the optical forward axis is `-Z` (`axialDepth = -viewZ`).
   * When omitted, sphere coordinates are already interpreted in camera-relative space
   * `(x_right, y_up, z_axial_forward)`.
   */
  readonly viewMatrix?: ArrayLike<number>;
}

export interface ClusterLodProjectedScale {
  readonly minScale: number;
  readonly maxScale: number;
}

function transformSphereToCameraAxial(
  sphere: readonly [number, number, number, number],
  instance: ClusterLodInstanceTransform,
  view: ClusterLodViewProjection,
): { readonly x: number; readonly y: number; readonly z: number; readonly r: number } {
  const k = instance.uniformScale ?? 1;
  let wx = sphere[0];
  let wy = sphere[1];
  let wz = sphere[2];
  const m = instance.worldMatrix;
  if (m !== undefined) {
    wx =
      (m[0] as number) * sphere[0] +
      (m[4] as number) * sphere[1] +
      (m[8] as number) * sphere[2] +
      (m[12] as number);
    wy =
      (m[1] as number) * sphere[0] +
      (m[5] as number) * sphere[1] +
      (m[9] as number) * sphere[2] +
      (m[13] as number);
    wz =
      (m[2] as number) * sphere[0] +
      (m[6] as number) * sphere[1] +
      (m[10] as number) * sphere[2] +
      (m[14] as number);
  }
  const v = view.viewMatrix;
  if (v !== undefined) {
    const vx =
      (v[0] as number) * wx + (v[4] as number) * wy + (v[8] as number) * wz + (v[12] as number);
    const vy =
      (v[1] as number) * wx + (v[5] as number) * wy + (v[9] as number) * wz + (v[13] as number);
    const vz =
      (v[2] as number) * wx + (v[6] as number) * wy + (v[10] as number) * wz + (v[14] as number);
    return { x: vx, y: vy, z: -vz, r: sphere[3] * k };
  }
  return { x: wx, y: wy, z: wz, r: sphere[3] * k };
}

/**
 * Exact Section 05 off-axis perspective LOD sphere projection:
 * - Orthographic views return `{ minScale: 1, maxScale: 1 }`.
 * - Spheres completely behind or tangent to the near plane (`z + r <= n`) return `{ minScale: 0, maxScale: 0 }`.
 * - Perspective views combine tangent cone angles and the near-plane cross-section to evaluate
 *   `minScale = max(z - r, n) * minCos` and `maxScale = max(z + r, n) * maxCos` with zero trig calls.
 */
export function projectLodSphere(
  sphere: readonly [number, number, number, number],
  instance: ClusterLodInstanceTransform,
  view: ClusterLodViewProjection,
): ClusterLodProjectedScale {
  if (view.isOrthographic === true) {
    return { minScale: 1, maxScale: 1 };
  }
  const n = Math.max(1e-6, view.near ?? 0.1);
  const { x, y, z, r } = transformSphereToCameraAxial(sphere, instance, view);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z) ||
    !Number.isFinite(r) ||
    r < 0
  ) {
    return { minScale: 0, maxScale: 0 };
  }
  if (z + r <= n) {
    return { minScale: 0, maxScale: 0 };
  }

  const xy = Math.hypot(x, y);
  const dSq = xy * xy + z * z;
  const rSq = r * r;
  const nearSliceHalfChord = Math.sqrt(Math.max(0, rSq - (n - z) * (n - z)));

  if (dSq <= rSq) {
    // Camera lies inside or on the LOD sphere; by ball convexity, the ray cone through
    // the clipped half-space `z' >= n` equals the ray cone through the near-plane slice.
    const minCos = n / Math.hypot(n, xy + nearSliceHalfChord);
    const innerU = Math.max(0, xy - nearSliceHalfChord);
    const maxCos = n / Math.hypot(n, innerU);
    return {
      minScale: Math.max(z - r, n) * minCos,
      maxScale: Math.max(z + r, n) * maxCos,
    };
  }

  const t = Math.sqrt(Math.max(0, dSq - rSq));
  const outerDot = z * t - xy * r;
  const zTanOuter = (t * outerDot) / dSq;
  const minCos = zTanOuter >= n ? outerDot / dSq : n / Math.hypot(n, xy + nearSliceHalfChord);

  let maxCos: number;
  if (xy <= r && z + Math.sqrt(Math.max(0, rSq - xy * xy)) >= n) {
    maxCos = 1;
  } else {
    const innerDot = z * t + xy * r;
    const zTanInner = (t * innerDot) / dSq;
    const innerU = Math.max(0, xy - nearSliceHalfChord);
    maxCos = zTanInner >= n ? innerDot / dSq : n / Math.hypot(n, innerU);
  }

  return {
    minScale: Math.max(z - r, n) * Math.max(0, Math.min(1, minCos)),
    maxScale: Math.max(z + r, n) * Math.max(0, Math.min(1, maxCos)),
  };
}

export interface ClusterLodCpuEvalRequest {
  readonly view: ClusterLodViewProjection;
  readonly instance?: ClusterLodInstanceTransform;
  /** Output index buffer capacity (defaults to `header.fallbackIndexCount`). */
  readonly indexCapacity?: number;
  /** Optional direct projected `sMin` override per group (for deterministic threshold/ULP probes). */
  readonly groupScaleOverrides?: Readonly<Record<number, number>>;
  /** Optional direct threshold override per group (defaults to `lodScale * uniformScale * group.error`). */
  readonly groupThresholdOverrides?: Readonly<Record<number, number>>;
  /** Optional explicit boolean gate per group (for multi-round probe combinations such as X/Y). */
  readonly groupAllowMask?: Readonly<Record<number, boolean>>;
  /** Optional conservative cluster frustum/occlusion predicate; never alters group decisions. */
  readonly isClusterVisible?: (cluster: ClusterLodClusterRecord, clusterIndex: number) => boolean;
}

export interface ClusterLodCpuEvalResult {
  /** Decision slots `[0 .. groupCount + 1]` (`0` = finest `1`, `1..groupCount` = groups, `groupCount + 1` = `0`). */
  readonly accept: Uint32Array;
  readonly selectedClusterIds: Uint32Array;
  readonly selectedIndices: Uint32Array;
  readonly selectedIndicesByMaterial: readonly Uint32Array[];
  readonly totalTriangles: number;
  readonly activeLevels: readonly number[];
  readonly overflowed: boolean;
  readonly usedIndexCount: number;
  /** 10 `u32` words matching the 40-byte paired `DrawIndexedIndirect` output (`[selectedDraw, fallbackDraw]`). */
  readonly drawPair: Uint32Array;
}

export interface ClusterLodEvalError {
  readonly code: 'cluster-lod-eval-invalid-view';
  readonly reason: string;
}

function evaluateGroupAcceptDecisions(
  asset: ClusterLodAsset,
  request: ClusterLodCpuEvalRequest,
  uniformScale: number,
): Uint32Array {
  const groupCount = asset.groups.length;
  const accept = new Uint32Array(groupCount + 2);
  accept[CLUSTER_LOD_FINEST_SENTINEL] = 1;
  accept[clusterLodBeyondRootSentinel(groupCount)] = 0;

  const instance = request.instance ?? {};
  for (const level of asset.levels) {
    const end = level.firstGroup + level.groupCount;
    for (let g = level.firstGroup; g < end; g++) {
      const grp = asset.groups[g] as ClusterLodGroupRecord;
      let priorOk = true;
      for (let k = 0; k < grp.inputCount; k++) {
        const inputClusterId = asset.inputs[grp.inputFirst + k] as number;
        const inputCluster = asset.clusters[inputClusterId] as ClusterLodClusterRecord;
        if (accept[inputCluster.producer] === 0) {
          priorOk = false;
          break;
        }
      }
      if (!priorOk || request.groupAllowMask?.[g] === false) {
        accept[g + 1] = 0;
        continue;
      }
      const overrideScale = request.groupScaleOverrides?.[g];
      const sMin =
        overrideScale !== undefined
          ? overrideScale
          : Math.fround(projectLodSphere(grp.sphere, instance, request.view).minScale);
      const overrideThreshold = request.groupThresholdOverrides?.[g];
      const threshold =
        overrideThreshold !== undefined
          ? overrideThreshold
          : Math.fround(Math.fround(request.view.lodScale * uniformScale) * Math.fround(grp.error));
      // Complementary equality rule (Section 05 & 08): equality stays on the finer side (`>`).
      accept[g + 1] = sMin > threshold ? 1 : 0;
    }
  }
  return accept;
}

/**
 * Evaluates the Section 08 fine-to-coarse Cluster LOD cut and index compaction on CPU,
 * matching the GPU `decide -> emit -> finish` pipeline and paired indirect draw fallback.
 */
function validateCpuEvalParameters(
  asset: ClusterLodAsset,
  request: ClusterLodCpuEvalRequest,
): Result<{ readonly uniformScale: number; readonly capacity: number }, ClusterLodEvalError> {
  const uniformScale = request.instance?.uniformScale ?? 1;
  if (!Number.isFinite(request.view.lodScale) || request.view.lodScale < 0) {
    return err({ code: 'cluster-lod-eval-invalid-view', reason: 'lodScale must be finite >= 0' });
  }
  if (!Number.isFinite(uniformScale) || uniformScale <= 0) {
    return err({
      code: 'cluster-lod-eval-invalid-view',
      reason: 'uniformScale must be finite > 0',
    });
  }
  const capacity = request.indexCapacity ?? asset.header.fallbackIndexCount;
  if (!Number.isInteger(capacity) || capacity < 0) {
    return err({
      code: 'cluster-lod-eval-invalid-view',
      reason: 'indexCapacity must be integer >= 0',
    });
  }
  return ok({ uniformScale, capacity });
}

function compactSelectedClusterIndices(
  asset: ClusterLodAsset,
  chosenClusters: readonly number[],
  usedIndexCount: number,
): Uint32Array {
  const selectedIndices = new Uint32Array(usedIndexCount);
  let writeCursor = 0;
  for (const c of chosenClusters) {
    const cl = asset.clusters[c] as ClusterLodClusterRecord;
    selectedIndices.set(
      asset.indices.subarray(cl.firstIndex, cl.firstIndex + cl.indexCount),
      writeCursor,
    );
    writeCursor += cl.indexCount;
  }
  return selectedIndices;
}

export function evaluateClusterLodCutCpu(
  asset: ClusterLodAsset,
  request: ClusterLodCpuEvalRequest,
): Result<ClusterLodCpuEvalResult, ClusterLodEvalError> {
  const paramRes = validateCpuEvalParameters(asset, request);
  if (!paramRes.ok) return paramRes;
  const { uniformScale, capacity } = paramRes.value;

  const accept = evaluateGroupAcceptDecisions(asset, request, uniformScale);
  const chosenClusters: number[] = [];
  const levelSet = new Set<number>();
  let usedIndexCount = 0;
  let overflowed = false;

  for (let c = 0; c < asset.clusters.length; c++) {
    const cl = asset.clusters[c] as ClusterLodClusterRecord;
    if (accept[cl.producer] === 0 || accept[cl.consumer] !== 0) continue;
    if (request.isClusterVisible !== undefined && !request.isClusterVisible(cl, c)) continue;

    const first = usedIndexCount;
    usedIndexCount += cl.indexCount;
    if (first > capacity || cl.indexCount > capacity - first) overflowed = true;
    chosenClusters.push(c);
    const clusterLevel =
      cl.producer === 0
        ? 0
        : unpackClusterLodGroupLevel(
            (asset.groups[cl.producer - 1] as ClusterLodGroupRecord).flags,
          ) + 1;
    levelSet.add(clusterLevel);
  }

  const activeLevels = [...levelSet].sort((a, b) => a - b);
  const selectedIndices = overflowed
    ? new Uint32Array(0)
    : compactSelectedClusterIndices(asset, chosenClusters, usedIndexCount);
  const selectedIndicesByMaterial: Uint32Array[] = [];
  for (let m = 0; m < asset.materialSlots.length; m++) {
    if (overflowed) {
      selectedIndicesByMaterial.push(new Uint32Array(0));
      continue;
    }
    const list: number[] = [];
    for (const c of chosenClusters) {
      const cl = asset.clusters[c] as ClusterLodClusterRecord;
      const ranges = asset.clusterMaterialRanges[c] ?? [];
      for (const rng of ranges) {
        if (rng.materialIndex !== m) continue;
        const start = cl.firstIndex + rng.firstTriangle * 3;
        const end = start + rng.triangleCount * 3;
        for (let i = start; i < end; i++) list.push(asset.indices[i] as number);
      }
    }
    selectedIndicesByMaterial.push(Uint32Array.from(list));
  }
  const drawPair = overflowed
    ? new Uint32Array([0, 1, 0, 0, 0, asset.header.fallbackIndexCount, 1, 0, 0, 0])
    : new Uint32Array([usedIndexCount, 1, 0, 0, 0, 0, 1, 0, 0, 0]);

  return ok({
    accept,
    selectedClusterIds: Uint32Array.from(chosenClusters),
    selectedIndices,
    selectedIndicesByMaterial,
    totalTriangles: overflowed ? asset.header.fallbackIndexCount / 3 : usedIndexCount / 3,
    activeLevels,
    overflowed,
    usedIndexCount,
    drawPair,
  });
}

/** Accepts either a validated static asset or its expanded runtime tables. */
export type ClusterLodRasterTables = Pick<
  ClusterLodAsset,
  'groupsBytes' | 'clustersBytes' | 'rasterBoundsBytes'
>;

function tableRecord(bytes: Uint8Array, index: number, stride: number): DataView | undefined {
  if (!Number.isSafeInteger(index) || index < 0 || (index + 1) * stride > bytes.byteLength)
    return undefined;
  return new DataView(bytes.buffer, bytes.byteOffset + index * stride, stride);
}

function readTriple(record: DataView, at: number): [number, number, number] {
  return [
    record.getFloat32(at, true),
    record.getFloat32(at + 4, true),
    record.getFloat32(at + 8, true),
  ];
}

export function readClusterLodRasterBounds(
  tables: ClusterLodRasterTables,
  clusterIndex: number,
): ClusterLodRasterBounds | undefined {
  const bytes = tables.rasterBoundsBytes;
  if (
    !bytes ||
    bytes.byteLength * CLUSTER_LOD_CLUSTER_STRIDE_BYTES !==
      tables.clustersBytes.byteLength * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES
  )
    return undefined;
  const record = tableRecord(bytes, clusterIndex, CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES);
  const cluster = tableRecord(tables.clustersBytes, clusterIndex, CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  if (!record || !cluster) return undefined;
  const producer = cluster.getUint32(0, true);
  const sphere =
    producer === 0
      ? cluster
      : tableRecord(tables.groupsBytes, producer - 1, CLUSTER_LOD_GROUP_STRIDE_BYTES);
  if (!sphere) return undefined;
  const at = producer === 0 ? 16 : 0;
  const lodSphere = [...readTriple(sphere, at), sphere.getFloat32(at + 12, true)] as const;
  const edge = record.getUint16(14, true);
  const edgeLength = unpackMagnitude(edge) * (edge & 0x8000 ? -1 : 1);
  const lodError = unpackMagnitude(record.getUint16(12, true));
  const center = readTriple(record, 0);
  const extent = readTriple(record, 16);
  if (
    !isFiniteSphere4(lodSphere) ||
    !center.every(Number.isFinite) ||
    !extent.every(isFiniteNonNeg) ||
    !Number.isFinite(edgeLength) ||
    !Number.isFinite(lodError) ||
    ((edge & 0x8000) !== 0) !== (producer === 0)
  )
    return undefined;
  return { center, extent, edgeLength, lodError, lodSphere };
}

export interface ClusterLodRasterView {
  /** Column-major local-to-camera affine TRS, camera looking down -Z. */
  readonly localToView: ArrayLike<number>;
  readonly viewportHeightPx: number;
  readonly projMatrixYScale: number;
  readonly near: number;
  /** Use positive infinity for an infinite perspective far plane. */
  readonly far: number;
  readonly isOrthographic?: boolean;
}

export const CLUSTER_LOD_DEFAULT_MIN_PIXELS_PER_EDGE_HW = 32;

export type ClusterLodRasterCandidate =
  | 'hardware-missing-bounds'
  | 'hardware-invalid-view'
  | 'hardware-clipping'
  | 'hardware-size'
  | 'software-candidate';

/**
 * Geometry-only reference for a selected, visible, static cluster. The default
 * hardware split is independent of the target LOD error. Device and material
 * eligibility (including compiled derivative use) remain separate requirements.
 */
export function classifyClusterLodRaster(
  tables: ClusterLodRasterTables,
  clusterIndex: number,
  view: ClusterLodRasterView,
): ClusterLodRasterCandidate {
  const bounds = readClusterLodRasterBounds(tables, clusterIndex);
  if (!bounds || bounds.edgeLength === 0) return 'hardware-missing-bounds';
  const { localToView: m, near, far, viewportHeightPx, projMatrixYScale } = view;
  const hwScale = Math.fround(
    computeClusterLodScale(
      viewportHeightPx,
      projMatrixYScale,
      CLUSTER_LOD_DEFAULT_MIN_PIXELS_PER_EDGE_HW,
    ),
  );
  if (
    !(near > 0 && far > near && hwScale > 0) ||
    !Number.isFinite(hwScale) ||
    m.length !== 16 ||
    m[3] !== 0 ||
    m[7] !== 0 ||
    m[11] !== 0 ||
    m[15] !== 1
  )
    return 'hardware-invalid-view';
  let scale = 0;
  for (let i = 0; i < 12; i += 4) {
    const axis = Math.hypot(m[i] as number, m[i + 1] as number, m[i + 2] as number);
    if (!Number.isFinite(axis) || axis === 0 || !Number.isFinite(m[12 + i / 4]))
      return 'hardware-invalid-view';
    scale = Math.max(scale, axis);
  }
  // AABB support along the view depth axis for standard near/far planes.
  // Touching either plane goes to hardware. Side planes alone do not force it.
  const { center: c, extent: e } = bounds;
  const x = m[2] as number,
    y = m[6] as number,
    z = m[10] as number;
  const depth = -(x * c[0] + y * c[1] + z * c[2] + (m[14] as number));
  const radius = Math.abs(x) * e[0] + Math.abs(y) * e[1] + Math.abs(z) * e[2];
  if (!(depth - radius > near && depth + radius < far)) return 'hardware-clipping';
  const projected = projectLodSphere(
    bounds.lodSphere,
    { uniformScale: scale },
    {
      viewMatrix: m,
      near,
      lodScale: hwScale,
      isOrthographic: view.isOrthographic === true,
    },
  );
  const boundary = Math.fround(
    Math.fround(Math.fround(scale) * Math.abs(bounds.edgeLength)) * hwScale,
  );
  return Math.fround(projected.minScale) < boundary ? 'hardware-size' : 'software-candidate';
}
