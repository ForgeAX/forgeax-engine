// Versioned binary streaming package format for Cluster LOD (Stage 2A):
// - Root Pack (`FXCR` v1): independently decodable & drawable coarse root geometry + page
//   directory (offsets, lengths, checksums, group-to-page dependencies). Startup never reads
//   the full original mesh.
// - Detail Pages (`FXCP` v1): independently fetchable, self-validating binary pages carrying
//   page-local compacted vertices, remapped indices, and cluster descriptors.

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAsset,
  type ClusterLodClusterRecord,
  type ClusterLodGroupRecord,
  type ClusterLodLevelRecord,
  clusterLodBeyondRootSentinel,
} from './cluster-lod-contract.js';
import {
  buildFallbackSubmeshesFromClusterSubset,
  type ClusterLodFallbackSubmesh,
  type ClusterLodMaterialRange,
  decodeClusterLodMaterialSectionBytes,
  encodeClusterLodMaterialSectionBytes,
  isTrivialSingleSlotZeroMaterialTables,
  synthesizeSingleSlotMaterialTables,
} from './cluster-lod-material-table.js';

import {
  CLUSTER_LOD_DETAIL_PAGE_COMPRESSED_VERSION,
  type ClusterLodPageCompressionMode,
  computeAssetPositionGrid,
  decodeCompressedDetailPageBinary,
  encodeCompressedDetailPageBinary,
  snapVertexBufferToAssetGrid,
} from './cluster-lod-streaming-compression.js';
/** Little-endian `'FXCR'` (ForgeAX Cluster Root Pack). */
export const CLUSTER_LOD_ROOT_PACK_MAGIC = 0x5243_5846;
/** Little-endian `'FXCP'` (ForgeAX Cluster Detail Page). */
export const CLUSTER_LOD_DETAIL_PAGE_MAGIC = 0x5043_5846;
export const CLUSTER_LOD_STREAMING_PACK_VERSION = 1 as const;
export const CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL = 2 as const;

export type ClusterLodStreamingPackErrorCode =
  | 'cluster-lod-root-pack-truncated'
  | 'cluster-lod-root-pack-magic-mismatch'
  | 'cluster-lod-root-pack-version-unsupported'
  | 'cluster-lod-root-pack-checksum-mismatch'
  | 'cluster-lod-root-pack-invalid'
  | 'cluster-lod-detail-page-truncated'
  | 'cluster-lod-detail-page-magic-mismatch'
  | 'cluster-lod-detail-page-version-unsupported'
  | 'cluster-lod-detail-page-checksum-mismatch'
  | 'cluster-lod-detail-page-invalid';

export interface ClusterLodStreamingPackError {
  readonly code: ClusterLodStreamingPackErrorCode;
  readonly message: string;
}

export interface ClusterLodDetailPageDirectoryEntry {
  readonly pageId: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly checksum: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly clusterCount: number;
}

export interface ClusterLodRootClusterEntry {
  readonly clusterId: number;
  readonly producer: number;
  readonly consumer: number;
  readonly localFirstIndex: number;
  readonly indexCount: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface ClusterLodRootPack {
  readonly version:
    | typeof CLUSTER_LOD_STREAMING_PACK_VERSION
    | typeof CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL;
  readonly generation: number;
  readonly vertexStrideBytes: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly boundsSphere: readonly [number, number, number, number];
  readonly groupCount: number;
  readonly levelCount: number;
  readonly totalClusterCount: number;
  readonly inputCount: number;
  readonly rootVertexCount: number;
  readonly rootIndexCount: number;
  readonly rootClusters: readonly ClusterLodRootClusterEntry[];
  readonly rootVertexBytes: Uint8Array;
  readonly rootIndices: Uint32Array;
  readonly groups: readonly ClusterLodGroupRecord[];
  readonly levels: readonly ClusterLodLevelRecord[];
  readonly clusters: readonly ClusterLodClusterRecord[];
  readonly inputs: Uint32Array;
  readonly pageDirectory: readonly ClusterLodDetailPageDirectoryEntry[];
  /** For each group `g`, the sorted unique detail page IDs required by its finer subtree. */
  readonly groupRequiredPages: readonly (readonly number[])[];
  /** Maps each clusterId to its owning detail pageId, or -1 if it resides in the Root Pack. */
  readonly clusterPageIds: Int32Array;
  readonly materialSlots?: readonly number[] | undefined;
  readonly rootFallbackIndices?: Uint32Array | undefined;
  readonly rootFallbackSubmeshes?: readonly ClusterLodFallbackSubmesh[] | undefined;
  readonly clusterMaterialRanges?: readonly (readonly ClusterLodMaterialRange[])[] | undefined;
}

export interface ClusterLodDetailPageClusterEntry {
  readonly clusterId: number;
  readonly localFirstIndex: number;
  readonly indexCount: number;
}

export interface ClusterLodDetailPage {
  readonly version: typeof CLUSTER_LOD_STREAMING_PACK_VERSION;
  readonly generation: number;
  readonly pageId: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly checksum: number;
  readonly clusters: readonly ClusterLodDetailPageClusterEntry[];
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array;
}

export interface ClusterLodStreamingPackageBuildOptions {
  /** Asset generation stamped into both Root Pack and every Detail Page. Default `1`. */
  readonly generation?: number | undefined;
  /** Target detail page count (if set, splits non-root clusters into this many pages). */
  readonly targetDetailPages?: number | undefined;
  /** Ordering axis used when splitting non-root clusters across detail pages. Default `'dag-consumer'`. */
  readonly partitionOrder?: 'dag-consumer' | 'spatial-x' | 'lod-coarse-first' | undefined;
  /** Soft upper bound in bytes per detail page when `targetDetailPages` is unset. Default `65536`. */
  readonly maxPageBytes?: number | undefined;
  /** Detail page payload compression mode. Default `'uncompressed'` (keeps Stage 2A `FXCP` v1). */
  readonly compressionMode?: ClusterLodPageCompressionMode | undefined;
  /** Power-of-two shift for shared asset-level integer position grid (`gridStep = 2^shift`). Default `-10`. */
  readonly targetQuantShift?: number | undefined;
}

export interface BuiltClusterLodStreamingPackage {
  readonly rootPackBytes: Uint8Array;
  readonly detailPageBlobs: readonly Uint8Array[];
  /** Concatenated detail pages blob matching `pageDirectory[i].byteOffset / byteLength`. */
  readonly pagesBlob: Uint8Array;
  readonly rootPack: ClusterLodRootPack;
  readonly compressionMode: ClusterLodPageCompressionMode;
  readonly gridStep: number;
}

export function fnv1a32(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let h = 0x811c_9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i] as number;
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return h >>> 0;
}

function compactGeometryForClusters(
  asset: ClusterLodAsset,
  clusterIds: readonly number[],
): {
  readonly vertexBytes: Uint8Array;
  readonly vertexCount: number;
  readonly indices: Uint32Array;
  readonly localRanges: readonly { readonly firstIndex: number; readonly indexCount: number }[];
} {
  const stride = asset.header.vertexStrideBytes;
  const srcVerts = asset.vertexBytes;
  const remap = new Map<number, number>();
  const orderedSrcVerts: number[] = [];
  let totalIdx = 0;
  for (const cid of clusterIds) {
    const c = asset.clusters[cid];
    if (c !== undefined) totalIdx += c.indexCount;
  }
  const outIndices = new Uint32Array(totalIdx);
  const localRanges: { firstIndex: number; indexCount: number }[] = [];
  let writeIdx = 0;
  for (const cid of clusterIds) {
    const c = asset.clusters[cid];
    if (c === undefined) continue;
    const first = writeIdx;
    for (let i = 0; i < c.indexCount; i++) {
      const srcV = asset.indices[c.firstIndex + i] as number;
      let dstV = remap.get(srcV);
      if (dstV === undefined) {
        dstV = orderedSrcVerts.length;
        remap.set(srcV, dstV);
        orderedSrcVerts.push(srcV);
      }
      outIndices[writeIdx++] = dstV;
    }
    localRanges.push({ firstIndex: first, indexCount: c.indexCount });
  }
  const outVerts = new Uint8Array(orderedSrcVerts.length * stride);
  for (let i = 0; i < orderedSrcVerts.length; i++) {
    const srcOff = (orderedSrcVerts[i] as number) * stride;
    outVerts.set(srcVerts.subarray(srcOff, srcOff + stride), i * stride);
  }
  return {
    vertexBytes: outVerts,
    vertexCount: orderedSrcVerts.length,
    indices: outIndices,
    localRanges,
  };
}

function encodeDetailPageBinary(args: {
  readonly generation: number;
  readonly pageId: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array;
  readonly clusters: readonly ClusterLodDetailPageClusterEntry[];
}): { readonly bytes: Uint8Array; readonly checksum: number } {
  // Header: 36 bytes (9 x u32):
  // [magic, version, generation, pageId, vertexStrideBytes, vertexCount, indexCount, clusterCount, checksum]
  const headerBytes = 36;
  const clusterTableBytes = args.clusters.length * 12;
  const indicesBytes = args.indices.byteLength;
  const totalBytes = headerBytes + clusterTableBytes + args.vertexBytes.byteLength + indicesBytes;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, CLUSTER_LOD_DETAIL_PAGE_MAGIC, true);
  dv.setUint32(4, CLUSTER_LOD_STREAMING_PACK_VERSION, true);
  dv.setUint32(8, args.generation >>> 0, true);
  dv.setUint32(12, args.pageId >>> 0, true);
  dv.setUint32(16, args.vertexStrideBytes >>> 0, true);
  dv.setUint32(20, args.vertexCount >>> 0, true);
  dv.setUint32(24, args.indices.length >>> 0, true);
  dv.setUint32(28, args.clusters.length >>> 0, true);

  let cursor = headerBytes;
  for (const cl of args.clusters) {
    dv.setUint32(cursor, cl.clusterId >>> 0, true);
    dv.setUint32(cursor + 4, cl.localFirstIndex >>> 0, true);
    dv.setUint32(cursor + 8, cl.indexCount >>> 0, true);
    cursor += 12;
  }
  out.set(args.vertexBytes, cursor);
  cursor += args.vertexBytes.byteLength;
  out.set(
    new Uint8Array(args.indices.buffer, args.indices.byteOffset, args.indices.byteLength),
    cursor,
  );
  const checksum = fnv1a32(out, headerBytes, out.byteLength);
  dv.setUint32(32, checksum, true);
  return { bytes: out, checksum };
}

export function decodeClusterLodDetailPage(
  bytes: Uint8Array,
): Result<ClusterLodDetailPage, ClusterLodStreamingPackError> {
  if (bytes.byteLength < 36) {
    return err({
      code: 'cluster-lod-detail-page-truncated',
      message: `Detail page too short (${bytes.byteLength} < 36 bytes)`,
    });
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== CLUSTER_LOD_DETAIL_PAGE_MAGIC) {
    return err({
      code: 'cluster-lod-detail-page-magic-mismatch',
      message: `Invalid detail page magic 0x${magic.toString(16)}`,
    });
  }
  const version = dv.getUint32(4, true);
  if (version === CLUSTER_LOD_DETAIL_PAGE_COMPRESSED_VERSION) {
    const decodedV2 = decodeCompressedDetailPageBinary(bytes);
    if (decodedV2 === undefined) {
      return err({
        code: 'cluster-lod-detail-page-checksum-mismatch',
        message: 'Compressed FXCP v2 detail page failed checksum or structural validation',
      });
    }
    return ok(decodedV2);
  }
  if (version !== CLUSTER_LOD_STREAMING_PACK_VERSION) {
    return err({
      code: 'cluster-lod-detail-page-version-unsupported',
      message: `Unsupported detail page version ${version}`,
    });
  }
  const generation = dv.getUint32(8, true);
  const pageId = dv.getUint32(12, true);
  const vertexStrideBytes = dv.getUint32(16, true);
  const vertexCount = dv.getUint32(20, true);
  const indexCount = dv.getUint32(24, true);
  const clusterCount = dv.getUint32(28, true);
  const storedChecksum = dv.getUint32(32, true);

  const actualChecksum = fnv1a32(bytes, 36, bytes.byteLength);
  if (actualChecksum !== storedChecksum) {
    return err({
      code: 'cluster-lod-detail-page-checksum-mismatch',
      message: `Detail page ${pageId} checksum mismatch (expected 0x${storedChecksum.toString(16)}, got 0x${actualChecksum.toString(16)})`,
    });
  }
  const expectedBytes = 36 + clusterCount * 12 + vertexCount * vertexStrideBytes + indexCount * 4;
  if (vertexStrideBytes === 0 || bytes.byteLength !== expectedBytes) {
    return err({
      code: 'cluster-lod-detail-page-invalid',
      message: `Detail page ${pageId} byte size mismatch (${bytes.byteLength} != ${expectedBytes})`,
    });
  }
  let cursor = 36;
  const clusters: ClusterLodDetailPageClusterEntry[] = [];
  for (let i = 0; i < clusterCount; i++) {
    const clusterId = dv.getUint32(cursor, true);
    const localFirstIndex = dv.getUint32(cursor + 4, true);
    const clIndexCount = dv.getUint32(cursor + 8, true);
    if (localFirstIndex + clIndexCount > indexCount) {
      return err({
        code: 'cluster-lod-detail-page-invalid',
        message: `Detail page ${pageId} cluster ${clusterId} index range out of bounds`,
      });
    }
    clusters.push({ clusterId, localFirstIndex, indexCount: clIndexCount });
    cursor += 12;
  }
  const vertLen = vertexCount * vertexStrideBytes;
  const vertexBytes = bytes.slice(cursor, cursor + vertLen);
  cursor += vertLen;
  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    const v = dv.getUint32(cursor + i * 4, true);
    if (v >= vertexCount) {
      return err({
        code: 'cluster-lod-detail-page-invalid',
        message: `Detail page ${pageId} index ${v} >= vertexCount ${vertexCount}`,
      });
    }
    indices[i] = v;
  }
  return ok({
    version: CLUSTER_LOD_STREAMING_PACK_VERSION,
    generation,
    pageId,
    vertexStrideBytes,
    vertexCount,
    indexCount,
    checksum: storedChecksum,
    clusters,
    vertexBytes,
    indices,
  });
}

function prepareRootPackV2MaterialBytes(pack: ClusterLodRootPack): {
  readonly encodedMat: ReturnType<typeof encodeClusterLodMaterialSectionBytes> | undefined;
  readonly matBytes: number;
} {
  const useV2 =
    pack.version === CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL ||
    !isTrivialSingleSlotZeroMaterialTables({
      materialSlots: pack.materialSlots,
      fallbackSubmeshes: pack.rootFallbackSubmeshes,
      clusterMaterialRanges: pack.clusterMaterialRanges,
    });
  if (
    !useV2 ||
    pack.materialSlots === undefined ||
    pack.rootFallbackSubmeshes === undefined ||
    pack.clusterMaterialRanges === undefined
  ) {
    return { encodedMat: undefined, matBytes: 0 };
  }
  const encodedMat = encodeClusterLodMaterialSectionBytes({
    materialSlots: pack.materialSlots,
    fallbackSubmeshes: pack.rootFallbackSubmeshes,
    clusterMaterialRanges: pack.clusterMaterialRanges,
  });
  const rootFbIdxBytes = pack.rootFallbackIndices?.byteLength ?? 0;
  return { encodedMat, matBytes: 8 + encodedMat.bytes.byteLength + rootFbIdxBytes };
}

function encodeRootPackBinary(pack: ClusterLodRootPack): Uint8Array {
  // Flatten groupRequiredPages as [offset, count] per group + u32 pageId pool
  const groupReqMeta = new Uint32Array(pack.groupCount * 2);
  const reqPool: number[] = [];
  for (let g = 0; g < pack.groupCount; g++) {
    const pages = pack.groupRequiredPages[g] ?? [];
    groupReqMeta[g * 2] = reqPool.length;
    groupReqMeta[g * 2 + 1] = pages.length;
    for (const p of pages) reqPool.push(p >>> 0);
  }
  const reqPoolU32 = new Uint32Array(reqPool);

  // Header: 100 bytes (25 x u32/f32):
  // 0:magic, 1:version, 2:generation, 3:checksum, 4:vertexStrideBytes,
  // 5:groupCount, 6:levelCount, 7:totalClusterCount, 8:inputCount,
  // 9:rootVertexCount, 10:rootIndexCount, 11:rootClusterCount, 12:detailPageCount, 13:reqPoolLen,
  // 14..16: boundsMin, 17..19: boundsMax, 20..23: boundsSphere, 24: pad
  const headerBytes = 100;
  const pageDirBytes = pack.pageDirectory.length * 28;
  const rootClustersBytes = pack.rootClusters.length * 36;
  const groupsBytes = pack.groupCount * CLUSTER_LOD_GROUP_STRIDE_BYTES;
  const levelsBytes = pack.levelCount * 8;
  const clustersBytes = pack.totalClusterCount * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
  const inputsBytes = pack.inputs.byteLength;
  const clusterPageIdsBytes = pack.clusterPageIds.byteLength;
  const groupReqMetaBytes = groupReqMeta.byteLength;
  const reqPoolBytes = reqPoolU32.byteLength;
  const rootVertBytes = pack.rootVertexBytes.byteLength;
  const rootIdxBytes = pack.rootIndices.byteLength;
  const { encodedMat, matBytes } = prepareRootPackV2MaterialBytes(pack);

  const totalBytes =
    headerBytes +
    pageDirBytes +
    rootClustersBytes +
    groupsBytes +
    levelsBytes +
    clustersBytes +
    inputsBytes +
    clusterPageIdsBytes +
    groupReqMetaBytes +
    reqPoolBytes +
    rootVertBytes +
    rootIdxBytes +
    matBytes;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, CLUSTER_LOD_ROOT_PACK_MAGIC, true);
  dv.setUint32(
    4,
    encodedMat !== undefined
      ? CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL
      : CLUSTER_LOD_STREAMING_PACK_VERSION,
    true,
  );
  dv.setUint32(8, pack.generation >>> 0, true);
  dv.setUint32(16, pack.vertexStrideBytes >>> 0, true);
  dv.setUint32(20, pack.groupCount >>> 0, true);
  dv.setUint32(24, pack.levelCount >>> 0, true);
  dv.setUint32(28, pack.totalClusterCount >>> 0, true);
  dv.setUint32(32, pack.inputCount >>> 0, true);
  dv.setUint32(36, pack.rootVertexCount >>> 0, true);
  dv.setUint32(40, pack.rootIndexCount >>> 0, true);
  dv.setUint32(44, pack.rootClusters.length >>> 0, true);
  dv.setUint32(48, pack.pageDirectory.length >>> 0, true);
  dv.setUint32(52, reqPoolU32.length >>> 0, true);
  dv.setFloat32(56, pack.boundsMin[0], true);
  dv.setFloat32(60, pack.boundsMin[1], true);
  dv.setFloat32(64, pack.boundsMin[2], true);
  dv.setFloat32(68, pack.boundsMax[0], true);
  dv.setFloat32(72, pack.boundsMax[1], true);
  dv.setFloat32(76, pack.boundsMax[2], true);
  dv.setFloat32(80, pack.boundsSphere[0], true);
  dv.setFloat32(84, pack.boundsSphere[1], true);
  dv.setFloat32(88, pack.boundsSphere[2], true);
  dv.setFloat32(92, pack.boundsSphere[3], true);
  dv.setUint32(96, encodedMat !== undefined ? encodedMat.bytes.byteLength : 0, true);

  let cursor = headerBytes;
  for (const pd of pack.pageDirectory) {
    dv.setUint32(cursor + 0, pd.pageId >>> 0, true);
    dv.setUint32(cursor + 4, pd.byteOffset >>> 0, true);
    dv.setUint32(cursor + 8, pd.byteLength >>> 0, true);
    dv.setUint32(cursor + 12, pd.checksum >>> 0, true);
    dv.setUint32(cursor + 16, pd.vertexCount >>> 0, true);
    dv.setUint32(cursor + 20, pd.indexCount >>> 0, true);
    dv.setUint32(cursor + 24, pd.clusterCount >>> 0, true);
    cursor += 28;
  }
  for (const rc of pack.rootClusters) {
    dv.setUint32(cursor + 0, rc.clusterId >>> 0, true);
    dv.setUint32(cursor + 4, rc.producer >>> 0, true);
    dv.setUint32(cursor + 8, rc.consumer >>> 0, true);
    dv.setUint32(cursor + 12, rc.localFirstIndex >>> 0, true);
    dv.setUint32(cursor + 16, rc.indexCount >>> 0, true);
    dv.setFloat32(cursor + 20, rc.bounds[0], true);
    dv.setFloat32(cursor + 24, rc.bounds[1], true);
    dv.setFloat32(cursor + 28, rc.bounds[2], true);
    dv.setFloat32(cursor + 32, rc.bounds[3], true);
    cursor += 36;
  }
  for (const g of pack.groups) {
    dv.setFloat32(cursor + 0, g.sphere[0], true);
    dv.setFloat32(cursor + 4, g.sphere[1], true);
    dv.setFloat32(cursor + 8, g.sphere[2], true);
    dv.setFloat32(cursor + 12, g.sphere[3], true);
    dv.setFloat32(cursor + 16, g.error, true);
    dv.setUint32(cursor + 20, g.inputFirst >>> 0, true);
    dv.setUint32(cursor + 24, g.inputCount >>> 0, true);
    dv.setUint32(cursor + 28, g.flags >>> 0, true);
    cursor += 32;
  }
  for (const lvl of pack.levels) {
    dv.setUint32(cursor + 0, lvl.firstGroup >>> 0, true);
    dv.setUint32(cursor + 4, lvl.groupCount >>> 0, true);
    cursor += 8;
  }
  for (const cl of pack.clusters) {
    dv.setUint32(cursor + 0, cl.producer >>> 0, true);
    dv.setUint32(cursor + 4, cl.consumer >>> 0, true);
    dv.setUint32(cursor + 8, cl.firstIndex >>> 0, true);
    dv.setUint32(cursor + 12, cl.indexCount >>> 0, true);
    dv.setFloat32(cursor + 16, cl.bounds[0], true);
    dv.setFloat32(cursor + 20, cl.bounds[1], true);
    dv.setFloat32(cursor + 24, cl.bounds[2], true);
    dv.setFloat32(cursor + 28, cl.bounds[3], true);
    cursor += 32;
  }
  const copyView = (view: ArrayBufferView) => {
    out.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), cursor);
    cursor += view.byteLength;
  };
  copyView(pack.inputs);
  copyView(pack.clusterPageIds);
  copyView(groupReqMeta);
  copyView(reqPoolU32);
  out.set(pack.rootVertexBytes, cursor);
  cursor += pack.rootVertexBytes.byteLength;
  copyView(pack.rootIndices);
  if (encodedMat !== undefined) {
    dv.setUint32(cursor, encodedMat.materialSectionCount >>> 0, true);
    dv.setUint32(cursor + 4, encodedMat.materialRangeCount >>> 0, true);
    cursor += 8;
    out.set(encodedMat.bytes, cursor);
    cursor += encodedMat.bytes.byteLength;
    if (pack.rootFallbackIndices !== undefined) {
      copyView(pack.rootFallbackIndices);
    }
  }

  const checksum = fnv1a32(out, headerBytes, out.byteLength);
  dv.setUint32(12, checksum, true);
  return out;
}

function decodeRootPackMaterialTail(params: {
  readonly bytes: Uint8Array;
  readonly dv: DataView;
  readonly cursor: number;
  readonly version: number;
  readonly matSectionByteLen: number;
  readonly clusters: readonly ClusterLodClusterRecord[];
  readonly rootIndices: Uint32Array;
  readonly rootIndexCount: number;
  readonly rootVertexCount: number;
}): Result<
  {
    readonly materialSlots: readonly number[];
    readonly rootFallbackIndices: Uint32Array;
    readonly rootFallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
    readonly clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[];
  },
  ClusterLodStreamingPackError
> {
  const clusterIndexCounts = params.clusters.map((c) => c.indexCount);
  if (params.version !== CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL) {
    return ok({
      materialSlots: [0],
      rootFallbackIndices: params.rootIndices,
      rootFallbackSubmeshes: [
        { firstIndex: 0, indexCount: params.rootIndexCount, materialSlot: 0 },
      ],
      clusterMaterialRanges: synthesizeSingleSlotMaterialTables(
        clusterIndexCounts,
        params.rootIndexCount,
        0,
      ).clusterMaterialRanges,
    });
  }
  let cursor = params.cursor;
  const matSecCount = params.dv.getUint32(cursor, true);
  const matRngCount = params.dv.getUint32(cursor + 4, true);
  cursor += 8;
  const matRes = decodeClusterLodMaterialSectionBytes({
    bytes: params.bytes,
    byteOffset: cursor,
    byteLength: params.matSectionByteLen,
    materialSectionCount: matSecCount,
    materialRangeCount: matRngCount,
    clusterIndexCounts,
    fallbackIndexCount: params.rootIndexCount,
  });
  if (!matRes.ok) {
    return err({
      code: 'cluster-lod-root-pack-invalid',
      message: `Root pack v2 material section invalid: ${matRes.error}`,
    });
  }
  cursor += params.matSectionByteLen;
  const rootFallbackIndices = new Uint32Array(params.rootIndexCount);
  for (let i = 0; i < params.rootIndexCount; i++) {
    const idx = params.dv.getUint32(cursor + i * 4, true);
    if (idx >= params.rootVertexCount) {
      return err({
        code: 'cluster-lod-root-pack-invalid',
        message: `Root fallback index ${idx} >= rootVertexCount ${params.rootVertexCount}`,
      });
    }
    rootFallbackIndices[i] = idx;
  }
  return ok({
    materialSlots: matRes.value.materialSlots,
    rootFallbackIndices,
    rootFallbackSubmeshes: matRes.value.fallbackSubmeshes,
    clusterMaterialRanges: matRes.value.clusterMaterialRanges,
  });
}

function validateRootPackEnvelope(
  bytes: Uint8Array,
): Result<
  { readonly dv: DataView; readonly version: 1 | 2; readonly generation: number },
  ClusterLodStreamingPackError
> {
  if (bytes.byteLength < 100) {
    return err({
      code: 'cluster-lod-root-pack-truncated',
      message: `Root pack too short (${bytes.byteLength} < 100 bytes)`,
    });
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== CLUSTER_LOD_ROOT_PACK_MAGIC) {
    return err({
      code: 'cluster-lod-root-pack-magic-mismatch',
      message: `Invalid root pack magic 0x${magic.toString(16)}`,
    });
  }
  const version = dv.getUint32(4, true);
  if (
    version !== CLUSTER_LOD_STREAMING_PACK_VERSION &&
    version !== CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL
  ) {
    return err({
      code: 'cluster-lod-root-pack-version-unsupported',
      message: `Unsupported root pack version ${version}`,
    });
  }
  const generation = dv.getUint32(8, true);
  const storedChecksum = dv.getUint32(12, true);
  const actualChecksum = fnv1a32(bytes, 100, bytes.byteLength);
  if (actualChecksum !== storedChecksum) {
    return err({
      code: 'cluster-lod-root-pack-checksum-mismatch',
      message: `Root pack checksum mismatch (expected 0x${storedChecksum.toString(16)}, got 0x${actualChecksum.toString(16)})`,
    });
  }
  return ok({ dv, version, generation });
}

export function decodeClusterLodRootPack(
  bytes: Uint8Array,
): Result<ClusterLodRootPack, ClusterLodStreamingPackError> {
  const envRes = validateRootPackEnvelope(bytes);
  if (!envRes.ok) return envRes;
  const { dv, version, generation } = envRes.value;
  const vertexStrideBytes = dv.getUint32(16, true);
  const groupCount = dv.getUint32(20, true);
  const levelCount = dv.getUint32(24, true);
  const totalClusterCount = dv.getUint32(28, true);
  const inputCount = dv.getUint32(32, true);
  const rootVertexCount = dv.getUint32(36, true);
  const rootIndexCount = dv.getUint32(40, true);
  const rootClusterCount = dv.getUint32(44, true);
  const detailPageCount = dv.getUint32(48, true);
  const reqPoolLen = dv.getUint32(52, true);

  const boundsMin: [number, number, number] = [
    dv.getFloat32(56, true),
    dv.getFloat32(60, true),
    dv.getFloat32(64, true),
  ];
  const boundsMax: [number, number, number] = [
    dv.getFloat32(68, true),
    dv.getFloat32(72, true),
    dv.getFloat32(76, true),
  ];
  const boundsSphere: [number, number, number, number] = [
    dv.getFloat32(80, true),
    dv.getFloat32(84, true),
    dv.getFloat32(88, true),
    dv.getFloat32(92, true),
  ];

  const matSectionByteLen =
    version === CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL ? dv.getUint32(96, true) : 0;
  const extraV2Bytes =
    version === CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL
      ? 8 + matSectionByteLen + rootIndexCount * 4
      : 0;
  const expectedBytes =
    100 +
    detailPageCount * 28 +
    rootClusterCount * 36 +
    groupCount * 32 +
    levelCount * 8 +
    totalClusterCount * 32 +
    inputCount * 4 +
    totalClusterCount * 4 +
    groupCount * 8 +
    reqPoolLen * 4 +
    rootVertexCount * vertexStrideBytes +
    rootIndexCount * 4 +
    extraV2Bytes;
  if (vertexStrideBytes === 0 || rootClusterCount === 0 || bytes.byteLength !== expectedBytes) {
    return err({
      code: 'cluster-lod-root-pack-invalid',
      message: `Root pack byte size or header invalid (${bytes.byteLength} != ${expectedBytes})`,
    });
  }

  let cursor = 100;
  const pageDirectory: ClusterLodDetailPageDirectoryEntry[] = [];
  for (let i = 0; i < detailPageCount; i++) {
    pageDirectory.push({
      pageId: dv.getUint32(cursor + 0, true),
      byteOffset: dv.getUint32(cursor + 4, true),
      byteLength: dv.getUint32(cursor + 8, true),
      checksum: dv.getUint32(cursor + 12, true),
      vertexCount: dv.getUint32(cursor + 16, true),
      indexCount: dv.getUint32(cursor + 20, true),
      clusterCount: dv.getUint32(cursor + 24, true),
    });
    cursor += 28;
  }
  const rootClusters: ClusterLodRootClusterEntry[] = [];
  for (let i = 0; i < rootClusterCount; i++) {
    rootClusters.push({
      clusterId: dv.getUint32(cursor + 0, true),
      producer: dv.getUint32(cursor + 4, true),
      consumer: dv.getUint32(cursor + 8, true),
      localFirstIndex: dv.getUint32(cursor + 12, true),
      indexCount: dv.getUint32(cursor + 16, true),
      bounds: [
        dv.getFloat32(cursor + 20, true),
        dv.getFloat32(cursor + 24, true),
        dv.getFloat32(cursor + 28, true),
        dv.getFloat32(cursor + 32, true),
      ],
    });
    cursor += 36;
  }
  const groups: ClusterLodGroupRecord[] = [];
  for (let i = 0; i < groupCount; i++) {
    groups.push({
      sphere: [
        dv.getFloat32(cursor + 0, true),
        dv.getFloat32(cursor + 4, true),
        dv.getFloat32(cursor + 8, true),
        dv.getFloat32(cursor + 12, true),
      ],
      error: dv.getFloat32(cursor + 16, true),
      inputFirst: dv.getUint32(cursor + 20, true),
      inputCount: dv.getUint32(cursor + 24, true),
      flags: dv.getUint32(cursor + 28, true),
    });
    cursor += 32;
  }
  const levels: ClusterLodLevelRecord[] = [];
  for (let i = 0; i < levelCount; i++) {
    levels.push({
      firstGroup: dv.getUint32(cursor + 0, true),
      groupCount: dv.getUint32(cursor + 4, true),
    });
    cursor += 8;
  }
  const clusters: ClusterLodClusterRecord[] = [];
  for (let i = 0; i < totalClusterCount; i++) {
    clusters.push({
      producer: dv.getUint32(cursor + 0, true),
      consumer: dv.getUint32(cursor + 4, true),
      firstIndex: dv.getUint32(cursor + 8, true),
      indexCount: dv.getUint32(cursor + 12, true),
      bounds: [
        dv.getFloat32(cursor + 16, true),
        dv.getFloat32(cursor + 20, true),
        dv.getFloat32(cursor + 24, true),
        dv.getFloat32(cursor + 28, true),
      ],
    });
    cursor += 32;
  }
  const readU32Arr = (len: number) => {
    const arr = new Uint32Array(len);
    for (let i = 0; i < len; i++) arr[i] = dv.getUint32(cursor + i * 4, true);
    cursor += len * 4;
    return arr;
  };
  const inputs = readU32Arr(inputCount);
  const clusterPageIds = new Int32Array(totalClusterCount);
  for (let i = 0; i < totalClusterCount; i++) {
    clusterPageIds[i] = dv.getInt32(cursor + i * 4, true);
  }
  cursor += totalClusterCount * 4;
  const groupReqMeta = readU32Arr(groupCount * 2);
  const reqPool = readU32Arr(reqPoolLen);
  const groupRequiredPages: number[][] = [];
  for (let g = 0; g < groupCount; g++) {
    const off = groupReqMeta[g * 2] as number;
    const cnt = groupReqMeta[g * 2 + 1] as number;
    const list: number[] = [];
    for (let i = 0; i < cnt; i++) list.push(reqPool[off + i] as number);
    groupRequiredPages.push(list);
  }
  const rootVertLen = rootVertexCount * vertexStrideBytes;
  const rootVertexBytes = bytes.slice(cursor, cursor + rootVertLen);
  cursor += rootVertLen;
  const rootIndices = readU32Arr(rootIndexCount);
  for (let i = 0; i < rootIndexCount; i++) {
    if ((rootIndices[i] as number) >= rootVertexCount) {
      return err({
        code: 'cluster-lod-root-pack-invalid',
        message: `Root index ${rootIndices[i]} >= rootVertexCount ${rootVertexCount}`,
      });
    }
  }

  const matTailRes = decodeRootPackMaterialTail({
    bytes,
    dv,
    cursor,
    version,
    matSectionByteLen,
    clusters,
    rootIndices,
    rootIndexCount,
    rootVertexCount,
  });
  if (!matTailRes.ok) return matTailRes;
  const { materialSlots, rootFallbackIndices, rootFallbackSubmeshes, clusterMaterialRanges } =
    matTailRes.value;

  return ok({
    version,
    generation,
    vertexStrideBytes,
    boundsMin,
    boundsMax,
    boundsSphere,
    groupCount,
    levelCount,
    totalClusterCount,
    inputCount,
    rootVertexCount,
    rootIndexCount,
    rootClusters,
    rootVertexBytes,
    rootIndices,
    groups,
    levels,
    clusters,
    inputs,
    pageDirectory,
    groupRequiredPages,
    clusterPageIds,
    materialSlots,
    rootFallbackIndices,
    rootFallbackSubmeshes,
    clusterMaterialRanges,
  });
}

function resolveCombinedAssetVertexBounds(asset: ClusterLodAsset):
  | {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    }
  | undefined {
  let bMinX = asset.header.boundsMin[0];
  let bMinY = asset.header.boundsMin[1];
  let bMinZ = asset.header.boundsMin[2];
  let bMaxX = asset.header.boundsMax[0];
  let bMaxY = asset.header.boundsMax[1];
  let bMaxZ = asset.header.boundsMax[2];
  if (
    !Number.isFinite(bMinX) ||
    !Number.isFinite(bMinY) ||
    !Number.isFinite(bMinZ) ||
    !Number.isFinite(bMaxX) ||
    !Number.isFinite(bMaxY) ||
    !Number.isFinite(bMaxZ)
  ) {
    return undefined;
  }
  const vDv = new DataView(
    asset.vertexBytes.buffer,
    asset.vertexBytes.byteOffset,
    asset.vertexBytes.byteLength,
  );
  const stride = asset.header.vertexStrideBytes;
  for (let v = 0; v < asset.header.vertexCount; v++) {
    const off = v * stride;
    const x = vDv.getFloat32(off + 0, true);
    const y = vDv.getFloat32(off + 4, true);
    const z = vDv.getFloat32(off + 8, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
    bMinX = Math.min(bMinX, x);
    bMinY = Math.min(bMinY, y);
    bMinZ = Math.min(bMinZ, z);
    bMaxX = Math.max(bMaxX, x);
    bMaxY = Math.max(bMaxY, y);
    bMaxZ = Math.max(bMaxZ, z);
  }
  return { min: [bMinX, bMinY, bMinZ], max: [bMaxX, bMaxY, bMaxZ] };
}

function resolveStreamingCompressionGrid(
  asset: ClusterLodAsset,
  options?: ClusterLodStreamingPackageBuildOptions,
): {
  readonly compressionMode: ClusterLodPageCompressionMode;
  readonly gridStep: number;
} {
  const requestedMode: ClusterLodPageCompressionMode = options?.compressionMode ?? 'uncompressed';
  if (requestedMode === 'uncompressed' || asset.header.vertexStrideBytes !== 48) {
    return { compressionMode: 'uncompressed', gridStep: 0 };
  }
  const bounds = resolveCombinedAssetVertexBounds(asset);
  if (bounds === undefined) return { compressionMode: 'uncompressed', gridStep: 0 };
  try {
    const grid = computeAssetPositionGrid(bounds.min, bounds.max, options?.targetQuantShift ?? -10);
    return { compressionMode: requestedMode, gridStep: grid.gridStep };
  } catch {
    return { compressionMode: 'uncompressed', gridStep: 0 };
  }
}

function groupDetailConsumers(
  asset: ClusterLodAsset,
  sortedDetail: readonly number[],
  buckets: number[][],
): number[][] | undefined {
  const target = buckets.length;
  // Keep each DAG consumer group contiguous within a single page whenever possible so
  // coarse LOD groups at long distance depend only on Page 0 instead of pulling all fine pages.
  const runs: number[][] = [];
  let curConsumer = -2;
  for (const cid of sortedDetail) {
    const c = (asset.clusters[cid] as ClusterLodClusterRecord).consumer;
    if (c !== curConsumer || runs.length === 0) {
      runs.push([cid]);
      curConsumer = c;
    } else {
      (runs[runs.length - 1] as number[]).push(cid);
    }
  }
  if (runs.length >= target) {
    let bucketIdx = 0;
    let placed = 0;
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r] as number[];
      const remainingRuns = runs.length - r;
      const remainingBuckets = target - bucketIdx;
      const threshold = ((bucketIdx + 1) * sortedDetail.length) / target;
      if (
        bucketIdx < target - 1 &&
        (buckets[bucketIdx] as number[]).length > 0 &&
        (placed >= threshold || remainingRuns <= remainingBuckets - 1)
      ) {
        bucketIdx++;
      }
      const b = buckets[bucketIdx] as number[];
      for (const cid of run) b.push(cid);
      placed += run.length;
    }
    return buckets.filter((b) => b.length > 0);
  }
  return undefined;
}

function partitionDetailClustersIntoPages(
  asset: ClusterLodAsset,
  detailClusterIds: readonly number[],
  options?: ClusterLodStreamingPackageBuildOptions,
): number[][] {
  if (detailClusterIds.length === 0) return [];
  const order = options?.partitionOrder ?? 'dag-consumer';
  const spatialFirst = order === 'spatial-x';
  const coarseFirst = order === 'lod-coarse-first';
  const sortedDetail = [...detailClusterIds].sort((a, b) => {
    const ca = asset.clusters[a] as ClusterLodClusterRecord;
    const cb = asset.clusters[b] as ClusterLodClusterRecord;
    if (spatialFirst) {
      const dx = ca.bounds[0] - cb.bounds[0];
      if (Math.abs(dx) > 1e-6) return dx;
    }
    if (ca.consumer !== cb.consumer) {
      return coarseFirst ? cb.consumer - ca.consumer : ca.consumer - cb.consumer;
    }
    return ca.bounds[0] - cb.bounds[0];
  });

  if (options?.targetDetailPages !== undefined && options.targetDetailPages > 0) {
    const target = Math.min(sortedDetail.length, Math.max(1, options.targetDetailPages | 0));
    const buckets: number[][] = Array.from({ length: target }, () => []);
    if (coarseFirst && target > 1) {
      const grouped = groupDetailConsumers(asset, sortedDetail, buckets);
      if (grouped) return grouped;
    }
    for (let i = 0; i < sortedDetail.length; i++) {
      const p = Math.min(target - 1, Math.floor((i * target) / sortedDetail.length));
      (buckets[p] as number[]).push(sortedDetail[i] as number);
    }
    return buckets;
  }

  const maxPageBytes = Math.max(4096, options?.maxPageBytes ?? 65536);
  const stride = asset.header.vertexStrideBytes;
  const buckets: number[][] = [];
  let cur: number[] = [];
  let estBytes = 0;
  for (const cid of sortedDetail) {
    const c = asset.clusters[cid] as ClusterLodClusterRecord;
    const cBytes = c.indexCount * 4 + Math.ceil(c.indexCount * 0.6) * stride;
    if (cur.length > 0 && estBytes + cBytes > maxPageBytes) {
      buckets.push(cur);
      cur = [];
      estBytes = 0;
    }
    cur.push(cid);
    estBytes += cBytes;
  }
  if (cur.length > 0) buckets.push(cur);
  return buckets;
}

function encodeStreamingDetailPages(
  asset: ClusterLodAsset,
  pageBuckets: readonly (readonly number[])[],
  generation: number,
  compressionMode: ClusterLodPageCompressionMode,
  gridStep: number,
  clusterPageIds: Int32Array,
): {
  readonly pageDirectory: readonly ClusterLodDetailPageDirectoryEntry[];
  readonly detailPageBlobs: readonly Uint8Array[];
  readonly pagesBlob: Uint8Array;
} {
  const pageDirectory: ClusterLodDetailPageDirectoryEntry[] = [];
  const detailPageBlobs: Uint8Array[] = [];
  let runningOffset = 0;
  for (let p = 0; p < pageBuckets.length; p++) {
    const bucket = pageBuckets[p] as readonly number[];
    for (const cid of bucket) clusterPageIds[cid] = p;
    const compacted = compactGeometryForClusters(asset, bucket);
    const pageClusters: ClusterLodDetailPageClusterEntry[] = bucket.map((cid, idx) => {
      const rng = compacted.localRanges[idx] as { firstIndex: number; indexCount: number };
      return { clusterId: cid, localFirstIndex: rng.firstIndex, indexCount: rng.indexCount };
    });
    const encoded =
      compressionMode !== 'uncompressed' && asset.header.vertexStrideBytes === 48
        ? encodeCompressedDetailPageBinary({
            generation,
            pageId: p,
            vertexStrideBytes: asset.header.vertexStrideBytes,
            vertexCount: compacted.vertexCount,
            vertexBytes: compacted.vertexBytes,
            indices: compacted.indices,
            clusters: pageClusters,
            mode: compressionMode,
            gridStep,
          })
        : encodeDetailPageBinary({
            generation,
            pageId: p,
            vertexStrideBytes: asset.header.vertexStrideBytes,
            vertexCount: compacted.vertexCount,
            vertexBytes: compacted.vertexBytes,
            indices: compacted.indices,
            clusters: pageClusters,
          });
    detailPageBlobs.push(encoded.bytes);
    pageDirectory.push({
      pageId: p,
      byteOffset: runningOffset,
      byteLength: encoded.bytes.byteLength,
      checksum: encoded.checksum,
      vertexCount: compacted.vertexCount,
      indexCount: compacted.indices.length,
      clusterCount: pageClusters.length,
    });
    runningOffset += encoded.bytes.byteLength;
  }

  const pagesBlob = new Uint8Array(runningOffset);
  for (let p = 0; p < detailPageBlobs.length; p++) {
    const pd = pageDirectory[p] as ClusterLodDetailPageDirectoryEntry;
    pagesBlob.set(detailPageBlobs[p] as Uint8Array, pd.byteOffset);
  }
  return { pageDirectory, detailPageBlobs, pagesBlob };
}

function computeGroupRequiredPages(asset: ClusterLodAsset, clusterPageIds: Int32Array): number[][] {
  const groupRequiredPages: number[][] = [];
  for (let g = 0; g < asset.groups.length; g++) {
    const grp = asset.groups[g] as ClusterLodGroupRecord;
    const pageSet = new Set<number>();
    for (let i = 0; i < grp.inputCount; i++) {
      const inCid = asset.inputs[grp.inputFirst + i] as number;
      const pId = clusterPageIds[inCid] ?? -1;
      if (pId >= 0) pageSet.add(pId);
    }
    groupRequiredPages.push(Array.from(pageSet).sort((a, b) => a - b));
  }
  return groupRequiredPages;
}

/**
 * Splits a cooked `ClusterLodAsset` into an independently drawable binary Root Pack (`FXCR`)
 * containing only coarsest root clusters `R` + page directory, plus independent binary Detail
 * Pages (`FXCP`) carrying finer clusters and compacted page-local vertices/indices.
 */
export function buildClusterLodStreamingPackage(
  asset: ClusterLodAsset,
  options?: ClusterLodStreamingPackageBuildOptions,
): BuiltClusterLodStreamingPackage {
  const generation = Math.max(1, (options?.generation ?? 1) | 0);
  const { compressionMode, gridStep } = resolveStreamingCompressionGrid(asset, options);
  const beyondRoot = clusterLodBeyondRootSentinel(asset.header.groupCount);
  const rootClusterIds: number[] = [];
  const detailClusterIds: number[] = [];
  for (let cid = 0; cid < asset.clusters.length; cid++) {
    const c = asset.clusters[cid] as ClusterLodClusterRecord;
    if (c.consumer === beyondRoot) {
      rootClusterIds.push(cid);
    } else {
      detailClusterIds.push(cid);
    }
  }

  const rootCompacted = compactGeometryForClusters(asset, rootClusterIds);
  const rootVertexBytesFinal =
    compressionMode !== 'uncompressed' && asset.header.vertexStrideBytes === 48
      ? snapVertexBufferToAssetGrid(
          rootCompacted.vertexBytes,
          rootCompacted.vertexCount,
          asset.header.vertexStrideBytes,
          gridStep,
        )
      : rootCompacted.vertexBytes;
  const rootClusters: ClusterLodRootClusterEntry[] = rootClusterIds.map((cid, i) => {
    const c = asset.clusters[cid] as ClusterLodClusterRecord;
    const rng = rootCompacted.localRanges[i] as { firstIndex: number; indexCount: number };
    return {
      clusterId: cid,
      producer: c.producer,
      consumer: c.consumer,
      localFirstIndex: rng.firstIndex,
      indexCount: rng.indexCount,
      bounds: c.bounds,
    };
  });

  const clusterPageIds = new Int32Array(asset.clusters.length).fill(-1);
  const pageBuckets = partitionDetailClustersIntoPages(asset, detailClusterIds, options);
  const { pageDirectory, detailPageBlobs, pagesBlob } = encodeStreamingDetailPages(
    asset,
    pageBuckets,
    generation,
    compressionMode,
    gridStep,
    clusterPageIds,
  );
  const groupRequiredPages = computeGroupRequiredPages(asset, clusterPageIds);
  const useMultiMatV2 = !isTrivialSingleSlotZeroMaterialTables({
    materialSlots: asset.materialSlots,
    fallbackSubmeshes: asset.fallbackSubmeshes,
    clusterMaterialRanges: asset.clusterMaterialRanges,
  });
  const rootFb = useMultiMatV2
    ? buildFallbackSubmeshesFromClusterSubset({
        clusterSlices: rootClusters.map((rc) => ({
          clusterId: rc.clusterId,
          firstIndex: rc.localFirstIndex,
          indexCount: rc.indexCount,
        })),
        sourceIndices: rootCompacted.indices,
        clusterMaterialRanges: asset.clusterMaterialRanges,
        materialSlots: asset.materialSlots,
      })
    : {
        fallbackIndices: rootCompacted.indices,
        fallbackSubmeshes: [
          { firstIndex: 0, indexCount: rootCompacted.indices.length, materialSlot: 0 },
        ],
      };

  const rootPack: ClusterLodRootPack = {
    version: useMultiMatV2
      ? CLUSTER_LOD_STREAMING_PACK_VERSION_MULTI_MATERIAL
      : CLUSTER_LOD_STREAMING_PACK_VERSION,
    generation,
    vertexStrideBytes: asset.header.vertexStrideBytes,
    boundsMin: asset.header.boundsMin,
    boundsMax: asset.header.boundsMax,
    boundsSphere: asset.header.boundsSphere,
    groupCount: asset.header.groupCount,
    levelCount: asset.header.levelCount,
    totalClusterCount: asset.header.clusterCount,
    inputCount: asset.header.inputCount,
    rootVertexCount: rootCompacted.vertexCount,
    rootIndexCount: rootCompacted.indices.length,
    rootClusters,
    rootVertexBytes: rootVertexBytesFinal,
    rootIndices: rootCompacted.indices,
    groups: asset.groups,
    levels: asset.levels,
    clusters: asset.clusters,
    inputs: asset.inputs,
    pageDirectory,
    groupRequiredPages,
    clusterPageIds,
    materialSlots: asset.materialSlots,
    rootFallbackIndices: rootFb.fallbackIndices,
    rootFallbackSubmeshes: rootFb.fallbackSubmeshes,
    clusterMaterialRanges: asset.clusterMaterialRanges,
  };
  const rootPackBytes = encodeRootPackBinary(rootPack);
  return {
    rootPackBytes,
    detailPageBlobs,
    pagesBlob,
    rootPack,
    compressionMode,
    gridStep,
  };
}
