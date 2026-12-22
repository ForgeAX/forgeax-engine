// UE 5.9.0 `Nanite::ERayTracingMode::Fallback` equivalent for Cluster LOD assets:
// selects a deterministic, watertight, bounded-triangle coarse cut from the Cluster LOD DAG
// (`levelsBytes` / `groupsBytes` / `clustersBytes` / `indices`) so huge Cluster LOD meshes
// never exceed hardware BLAS primitive limits or inflate `scene_rt_triangles` / Card Capture,
// while full-detail Cluster LOD rasterization continues using the unmodified DAG & fallback IB.

import { buildOrthographicGroupErrors } from './cluster-lod-hierarchy.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_LEVEL_STRIDE_BYTES,
  type ClusterLodAssetTables,
  type ClusterLodFallbackSubmeshItem,
  type ClusterLodMaterialRangeItem,
} from './cluster-lod-types.js';

/** Default maximum triangle budget for a static Cluster LOD Ray Tracing proxy cut. */
export const DEFAULT_CLUSTER_LOD_RT_PROXY_MAX_TRIANGLES = 65_536;

export interface ClusterLodRayTracingProxy {
  readonly indices: Uint32Array;
  readonly submeshes: readonly ClusterLodFallbackSubmeshItem[];
  readonly usedCoarseCut: boolean;
  readonly triangleCount: number;
  readonly sourceTriangleCount: number;
  readonly selectedErrorThreshold: number;
}

function passthroughProxy(
  tables: ClusterLodAssetTables,
  sourceTriangles: number,
): ClusterLodRayTracingProxy {
  const defaultSlot = tables.materialSlots?.[0] ?? 0;
  const submeshes: readonly ClusterLodFallbackSubmeshItem[] =
    tables.fallbackSubmeshes && tables.fallbackSubmeshes.length > 0
      ? tables.fallbackSubmeshes
      : [{ firstIndex: 0, indexCount: tables.fallbackIndices.length, materialSlot: defaultSlot }];
  return {
    indices: tables.fallbackIndices,
    submeshes,
    usedCoarseCut: false,
    triangleCount: sourceTriangles,
    sourceTriangleCount: sourceTriangles,
    selectedErrorThreshold: 0,
  };
}

function isGroupAccepted(
  groupErrors: Float32Array,
  groupCount: number,
  id: number,
  thresh: number,
): boolean {
  if (id === 0) return true;
  if (id > groupCount) return false;
  const err = groupErrors[id] as number;
  return err >= 0 && err <= thresh;
}

function parseValidLevelRanges(tables: ClusterLodAssetTables): [number, number][] | null {
  if (
    tables.levelCount <= 0 ||
    tables.groupCount <= 0 ||
    tables.clusterCount <= 0 ||
    tables.levelsBytes.byteLength < tables.levelCount * CLUSTER_LOD_LEVEL_STRIDE_BYTES ||
    tables.groupsBytes.byteLength < tables.groupCount * CLUSTER_LOD_GROUP_STRIDE_BYTES ||
    tables.clustersBytes.byteLength < tables.clusterCount * CLUSTER_LOD_CLUSTER_STRIDE_BYTES
  ) {
    return null;
  }
  const lvlDv = new DataView(
    tables.levelsBytes.buffer,
    tables.levelsBytes.byteOffset,
    tables.levelsBytes.byteLength,
  );
  const levelRanges: [number, number][] = [];
  for (let l = 0; l < tables.levelCount; l++) {
    const first = lvlDv.getUint32(l * CLUSTER_LOD_LEVEL_STRIDE_BYTES, true);
    const count = lvlDv.getUint32(l * CLUSTER_LOD_LEVEL_STRIDE_BYTES + 4, true);
    if (first + count > tables.groupCount) return null;
    levelRanges.push([first, count]);
  }
  return levelRanges;
}

function collectSortedThresholds(groupErrors: Float32Array, groupCount: number): number[] {
  const uniqueSet = new Set<number>([0]);
  for (let i = 1; i <= groupCount; i++) {
    const err = groupErrors[i] as number;
    if (err >= 0 && Number.isFinite(err)) uniqueSet.add(err);
  }
  return Array.from(uniqueSet).sort((a, b) => a - b);
}

function countCutIndices(
  clDv: DataView,
  clusterCount: number,
  srcLen: number,
  groupErrors: Float32Array,
  groupCount: number,
  thresh: number,
): number {
  let total = 0;
  for (let cid = 0; cid < clusterCount; cid++) {
    const base = cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const prod = clDv.getUint32(base, true);
    if (!isGroupAccepted(groupErrors, groupCount, prod, thresh)) continue;
    const cons = clDv.getUint32(base + 4, true);
    if (cons > 0 && isGroupAccepted(groupErrors, groupCount, cons, thresh)) continue;
    const first = clDv.getUint32(base + 8, true);
    const count = clDv.getUint32(base + 12, true);
    if (first + count <= srcLen) total += count;
  }
  return total;
}

function selectCutThreshold(
  thresholds: readonly number[],
  clDv: DataView,
  clusterCount: number,
  srcLen: number,
  groupErrors: Float32Array,
  groupCount: number,
  maxIndices: number,
): number {
  let lo = 0;
  let hi = thresholds.length - 1;
  let bestIdx = hi;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cnt = countCutIndices(
      clDv,
      clusterCount,
      srcLen,
      groupErrors,
      groupCount,
      thresholds[mid] as number,
    );
    if (cnt <= maxIndices) {
      bestIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return thresholds[bestIdx] as number;
}

function collectSelectedClusters(
  clDv: DataView,
  clusterCount: number,
  srcLen: number,
  groupErrors: Float32Array,
  groupCount: number,
  selectedThresh: number,
): { selectedClusters: number[]; totalIndices: number } {
  const selectedClusters: number[] = [];
  let totalIndices = 0;
  for (let cid = 0; cid < clusterCount; cid++) {
    const base = cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const prod = clDv.getUint32(base, true);
    if (!isGroupAccepted(groupErrors, groupCount, prod, selectedThresh)) continue;
    const cons = clDv.getUint32(base + 4, true);
    if (cons > 0 && isGroupAccepted(groupErrors, groupCount, cons, selectedThresh)) continue;
    const first = clDv.getUint32(base + 8, true);
    const count = clDv.getUint32(base + 12, true);
    if (count > 0 && count % 3 === 0 && first + count <= srcLen) {
      selectedClusters.push(cid);
      totalIndices += count;
    }
  }
  return { selectedClusters, totalIndices };
}

function packSingleMaterialProxy(
  tables: ClusterLodAssetTables,
  clDv: DataView,
  selectedClusters: readonly number[],
  totalIndices: number,
  sourceTriangles: number,
  selectedThresh: number,
): ClusterLodRayTracingProxy {
  const out = new Uint32Array(totalIndices);
  let cursor = 0;
  for (let i = 0; i < selectedClusters.length; i++) {
    const cid = selectedClusters[i] as number;
    const base = cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const first = clDv.getUint32(base + 8, true);
    const count = clDv.getUint32(base + 12, true);
    out.set(tables.indices.subarray(first, first + count), cursor);
    cursor += count;
  }
  const defaultSlot = tables.materialSlots?.[0] ?? tables.fallbackSubmeshes?.[0]?.materialSlot ?? 0;
  return {
    indices: out,
    submeshes: [{ firstIndex: 0, indexCount: cursor, materialSlot: defaultSlot }],
    usedCoarseCut: true,
    triangleCount: Math.floor(cursor / 3),
    sourceTriangleCount: sourceTriangles,
    selectedErrorThreshold: selectedThresh,
  };
}

function packMultiMaterialProxy(
  tables: ClusterLodAssetTables,
  clDv: DataView,
  fbSubs: readonly ClusterLodFallbackSubmeshItem[],
  matRanges: readonly (readonly ClusterLodMaterialRangeItem[])[],
  selectedClusters: readonly number[],
  sourceTriangles: number,
  selectedThresh: number,
): ClusterLodRayTracingProxy {
  const sectionCount = fbSubs.length;
  const sectionCounts = new Uint32Array(sectionCount);
  for (let i = 0; i < selectedClusters.length; i++) {
    const ranges = matRanges[selectedClusters[i] as number];
    if (ranges === undefined) continue;
    for (let r = 0; r < ranges.length; r++) {
      const rng = ranges[r] as ClusterLodMaterialRangeItem;
      if (rng.materialIndex >= 0 && rng.materialIndex < sectionCount) {
        sectionCounts[rng.materialIndex] =
          (sectionCounts[rng.materialIndex] as number) + rng.triangleCount * 3;
      }
    }
  }
  const sectionCursors = new Uint32Array(sectionCount);
  const submeshes: ClusterLodFallbackSubmeshItem[] = [];
  let packedTotal = 0;
  for (let m = 0; m < sectionCount; m++) {
    const cnt = sectionCounts[m] as number;
    sectionCursors[m] = packedTotal;
    submeshes.push({
      firstIndex: packedTotal,
      indexCount: cnt,
      materialSlot: tables.materialSlots?.[m] ?? fbSubs[m]?.materialSlot ?? m,
    });
    packedTotal += cnt;
  }
  if (packedTotal === 0) return passthroughProxy(tables, sourceTriangles);

  const srcLen = tables.indices.length;
  const out = new Uint32Array(packedTotal);
  for (let i = 0; i < selectedClusters.length; i++) {
    const cid = selectedClusters[i] as number;
    const first = clDv.getUint32(cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES + 8, true);
    const ranges = matRanges[cid];
    if (ranges === undefined) continue;
    for (let r = 0; r < ranges.length; r++) {
      const rng = ranges[r] as ClusterLodMaterialRangeItem;
      if (rng.materialIndex < 0 || rng.materialIndex >= sectionCount) continue;
      const srcStart = first + rng.firstTriangle * 3;
      const srcCount = rng.triangleCount * 3;
      if (srcStart + srcCount > srcLen) continue;
      const dst = sectionCursors[rng.materialIndex] as number;
      out.set(tables.indices.subarray(srcStart, srcStart + srcCount), dst);
      sectionCursors[rng.materialIndex] = dst + srcCount;
    }
  }
  return {
    indices: out,
    submeshes,
    usedCoarseCut: true,
    triangleCount: Math.floor(packedTotal / 3),
    sourceTriangleCount: sourceTriangles,
    selectedErrorThreshold: selectedThresh,
  };
}

/**
 * Selects a static watertight coarse DAG cut with `triangleCount <= maxTriangles` (or the
 * coarsest valid cut in the DAG if even the root cut exceeds `maxTriangles`).
 *
 * When `tables.fallbackIndices.length / 3 <= maxTriangles`, returns `tables.fallbackIndices`
 * directly with zero allocation.
 */
export function buildClusterLodRayTracingProxy(
  tables: ClusterLodAssetTables,
  maxTriangles = DEFAULT_CLUSTER_LOD_RT_PROXY_MAX_TRIANGLES,
): ClusterLodRayTracingProxy {
  const sourceTriangles = Math.floor(tables.fallbackIndices.length / 3);
  const budget = Math.max(1, Math.floor(maxTriangles));
  if (sourceTriangles <= budget) return passthroughProxy(tables, sourceTriangles);

  const levelRanges = parseValidLevelRanges(tables);
  if (levelRanges === null) return passthroughProxy(tables, sourceTriangles);

  const groupErrors = buildOrthographicGroupErrors(tables, levelRanges);
  const thresholds = collectSortedThresholds(groupErrors, tables.groupCount);
  const clDv = new DataView(
    tables.clustersBytes.buffer,
    tables.clustersBytes.byteOffset,
    tables.clustersBytes.byteLength,
  );
  const selectedThresh = selectCutThreshold(
    thresholds,
    clDv,
    tables.clusterCount,
    tables.indices.length,
    groupErrors,
    tables.groupCount,
    budget * 3,
  );
  const { selectedClusters, totalIndices } = collectSelectedClusters(
    clDv,
    tables.clusterCount,
    tables.indices.length,
    groupErrors,
    tables.groupCount,
    selectedThresh,
  );
  if (totalIndices === 0 || totalIndices >= tables.fallbackIndices.length) {
    return passthroughProxy(tables, sourceTriangles);
  }

  const fbSubs = tables.fallbackSubmeshes;
  const matRanges = tables.clusterMaterialRanges;
  if (
    fbSubs !== undefined &&
    fbSubs.length > 1 &&
    matRanges !== undefined &&
    matRanges.length === tables.clusterCount
  ) {
    return packMultiMaterialProxy(
      tables,
      clDv,
      fbSubs,
      matRanges,
      selectedClusters,
      sourceTriangles,
      selectedThresh,
    );
  }
  return packSingleMaterialProxy(
    tables,
    clDv,
    selectedClusters,
    totalIndices,
    sourceTriangles,
    selectedThresh,
  );
}
