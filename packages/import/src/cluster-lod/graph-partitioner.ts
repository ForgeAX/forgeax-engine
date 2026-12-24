// Deterministic balanced recursive graph bisection with Fiduccia-Mattheyses
// boundary swap refinement for Section 01 triangle partitioning ([124, 128]
// triangles, <= 256 vertices, shared-edge weight 260 + spatial locality 1) and
// Section 01 cluster grouping ([8, 32] clusters, sharedEdgeCount * (siblings ? 12 : 16) + 4).

import { linkScanIslands } from './scan-locality.js';
import type { AnalyzedTopologyDomain } from './topology-domain.js';

export const TRIANGLE_SHARED_EDGE_WEIGHT = 260;
export const SPATIAL_LOCALITY_WEAK_WEIGHT = 1;

export interface WeightedGraphEdge {
  readonly u: number;
  readonly v: number;
  readonly weight: number;
}

export interface WeightedGraphInput {
  readonly nodeCount: number;
  /** Interleaved `(cx, cy, cz)` centroids of length `nodeCount * 3`. */
  readonly centroids: Float64Array;
  readonly edges: readonly WeightedGraphEdge[];
}

interface AdjEntry {
  to: number;
  weight: number;
}

function expandBits10(v: number): number {
  let x = Math.max(0, Math.min(1023, v | 0));
  x = (x | (x << 16)) & 0x0300_00ff;
  x = (x | (x << 8)) & 0x0300_f00f;
  x = (x | (x << 4)) & 0x030c_30c3;
  x = (x | (x << 2)) & 0x0924_9249;
  return x >>> 0;
}

function computeMortonOrder(centroids: Float64Array, subset: readonly number[]): number[] {
  if (subset.length <= 1) return [...subset];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (const id of subset) {
    const x = centroids[id * 3] as number;
    const y = centroids[id * 3 + 1] as number;
    const z = centroids[id * 3 + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const sx = maxX > minX ? 1023 / (maxX - minX) : 0;
  const sy = maxY > minY ? 1023 / (maxY - minY) : 0;
  const sz = maxZ > minZ ? 1023 / (maxZ - minZ) : 0;

  const keyed = subset.map((id) => {
    const ix = Math.round(((centroids[id * 3] as number) - minX) * sx);
    const iy = Math.round(((centroids[id * 3 + 1] as number) - minY) * sy);
    const iz = Math.round(((centroids[id * 3 + 2] as number) - minZ) * sz);
    const code = (expandBits10(ix) | (expandBits10(iy) << 1) | (expandBits10(iz) << 2)) >>> 0;
    return { id, code };
  });
  keyed.sort((a, b) => (a.code !== b.code ? a.code - b.code : a.id - b.id));
  return keyed.map((k) => k.id);
}

function addUndirectedWeight(adj: Map<number, number>[], u: number, v: number, w: number): void {
  if (u === v || w <= 0) return;
  const mapU = adj[u] as Map<number, number>;
  const mapV = adj[v] as Map<number, number>;
  mapU.set(v, (mapU.get(v) ?? 0) + w);
  mapV.set(u, (mapV.get(u) ?? 0) + w);
}

type ScanOrder = () => { order: readonly number[]; centers: Float64Array };

function buildAdjacencyWithSpatialLinks(
  graph: WeightedGraphInput,
  scanOrder?: ScanOrder,
): AdjEntry[][] {
  const n = graph.nodeCount;
  const maps: Map<number, number>[] = Array.from({ length: n }, () => new Map<number, number>());
  for (const e of graph.edges) {
    addUndirectedWeight(maps, e.u, e.v, e.weight);
  }
  if (scanOrder) linkScanIslands(maps, scanOrder, SPATIAL_LOCALITY_WEAK_WEIGHT);
  else linkSpatialNeighbors(graph, maps);
  return maps.map((m) =>
    [...m.entries()].sort((a, b) => a[0] - b[0]).map(([to, weight]) => ({ to, weight })),
  );
}

function linkSpatialNeighbors(graph: WeightedGraphInput, maps: Map<number, number>[]): void {
  const n = graph.nodeCount;
  const allIds = Array.from({ length: n }, (_, i) => i);
  const morton = computeMortonOrder(graph.centroids, allIds);
  for (let i = 0; i + 1 < morton.length; i++) {
    addUndirectedWeight(
      maps,
      morton[i] as number,
      morton[i + 1] as number,
      SPATIAL_LOCALITY_WEAK_WEIGHT,
    );
    if (i + 2 < morton.length) {
      addUndirectedWeight(
        maps,
        morton[i] as number,
        morton[i + 2] as number,
        SPATIAL_LOCALITY_WEAK_WEIGHT,
      );
    }
  }
}

function buildSubgraph(globalAdj: readonly AdjEntry[][], subset: readonly number[]): AdjEntry[][] {
  const m = subset.length;
  const globalToLocal = new Map<number, number>();
  for (let i = 0; i < m; i++) globalToLocal.set(subset[i] as number, i);

  const localAdj: AdjEntry[][] = Array.from({ length: m }, () => []);
  for (let i = 0; i < m; i++) {
    const gId = subset[i] as number;
    const list = localAdj[i] as AdjEntry[];
    for (const nb of globalAdj[gId] as AdjEntry[]) {
      const localTo = globalToLocal.get(nb.to);
      if (localTo !== undefined) list.push({ to: localTo, weight: nb.weight });
    }
  }
  return localAdj;
}

function computeSplitLeftCount(size: number, minPartSize: number, maxPartSize: number): number {
  const targetParts = Math.ceil(size / maxPartSize);
  const leftParts = Math.max(1, Math.floor(targetParts / 2));
  const rightParts = targetParts - leftParts;
  if (size >= targetParts * minPartSize) {
    return Math.min(leftParts * maxPartSize, size - rightParts * minPartSize);
  }
  return Math.max(1, Math.min(size - 1, Math.round((size * leftParts) / targetParts)));
}

function bfsFarthestNode(localAdj: readonly AdjEntry[][], start: number): number {
  const m = localAdj.length;
  const dist = new Int32Array(m).fill(-1);
  const queue = new Int32Array(m);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;
  let last = start;

  while (head < tail) {
    const u = queue[head++] as number;
    last = u;
    for (const nb of localAdj[u] as AdjEntry[]) {
      if (nb.weight > SPATIAL_LOCALITY_WEAK_WEIGHT && dist[nb.to] === -1) {
        dist[nb.to] = (dist[u] as number) + 1;
        queue[tail++] = nb.to;
      }
    }
  }
  return last;
}

function growSeedPartition(
  localAdj: readonly AdjEntry[][],
  seed: number,
  leftCount: number,
): Uint8Array {
  const m = localAdj.length;
  const side = new Uint8Array(m).fill(1);
  const affinity = new Float64Array(m);
  let picked = 0;
  let nextNode = seed;

  while (picked < leftCount && nextNode >= 0) {
    side[nextNode] = 0;
    picked += 1;
    for (const nb of localAdj[nextNode] as AdjEntry[]) {
      if (side[nb.to] === 1) affinity[nb.to] = (affinity[nb.to] as number) + nb.weight;
    }
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < m; i++) {
      if (side[i] === 1 && (affinity[i] as number) > bestScore) {
        bestScore = affinity[i] as number;
        best = i;
      }
    }
    nextNode = best;
  }
  return side;
}

function axisProjectionPartition(
  centroids: Float64Array,
  subset: readonly number[],
  ax: number,
  ay: number,
  az: number,
  leftCount: number,
): Uint8Array {
  const m = subset.length;
  const order = Array.from({ length: m }, (_, i) => {
    const g = subset[i] as number;
    const proj =
      (centroids[g * 3] as number) * ax +
      (centroids[g * 3 + 1] as number) * ay +
      (centroids[g * 3 + 2] as number) * az;
    return { i, proj };
  });
  order.sort((a, b) => (a.proj !== b.proj ? a.proj - b.proj : a.i - b.i));
  const side = new Uint8Array(m).fill(1);
  for (let k = 0; k < leftCount; k++) side[(order[k] as { i: number }).i] = 0;
  return side;
}

function evaluateCutWeight(localAdj: readonly AdjEntry[][], side: Uint8Array): number {
  let cut = 0;
  for (let u = 0; u < localAdj.length; u++) {
    const su = side[u];
    for (const nb of localAdj[u] as AdjEntry[]) {
      if (nb.to > u && su !== side[nb.to]) cut += nb.weight;
    }
  }
  return cut;
}

function edgeWeightBetween(localAdj: readonly AdjEntry[][], u: number, v: number): number {
  for (const nb of localAdj[u] as AdjEntry[]) {
    if (nb.to === v) return nb.weight;
  }
  return 0;
}

function refinePartitionFmSwaps(localAdj: readonly AdjEntry[][], side: Uint8Array): void {
  const m = localAdj.length;
  const gains = new Float64Array(m);

  for (let pass = 0; pass < 4; pass++) {
    for (let u = 0; u < m; u++) {
      let g = 0;
      const su = side[u];
      for (const nb of localAdj[u] as AdjEntry[]) {
        g += side[nb.to] === su ? -nb.weight : nb.weight;
      }
      gains[u] = g;
    }

    const leftBoundary: number[] = [];
    const rightBoundary: number[] = [];
    for (let u = 0; u < m; u++) {
      if ((gains[u] as number) <= -1e9) continue;
      const hasCross = (localAdj[u] as AdjEntry[]).some((nb) => side[nb.to] !== side[u]);
      if (!hasCross) continue;
      if (side[u] === 0) leftBoundary.push(u);
      else rightBoundary.push(u);
    }

    leftBoundary.sort((a, b) => (gains[b] as number) - (gains[a] as number) || a - b);
    rightBoundary.sort((a, b) => (gains[b] as number) - (gains[a] as number) || a - b);

    const pairLimit = Math.min(leftBoundary.length, rightBoundary.length, 24);
    let swapped = false;
    const usedRight = new Uint8Array(rightBoundary.length);

    for (let li = 0; li < pairLimit; li++) {
      const u = leftBoundary[li] as number;
      const swappedPair = trySwapLeftWithBestRight(
        u,
        rightBoundary,
        usedRight,
        pairLimit,
        localAdj,
        side,
        gains,
      );
      if (swappedPair) swapped = true;
    }
    if (!swapped) break;
  }
}

function trySwapLeftWithBestRight(
  u: number,
  rightBoundary: readonly number[],
  usedRight: Uint8Array,
  pairLimit: number,
  localAdj: readonly AdjEntry[][],
  side: Uint8Array,
  gains: Float64Array,
): boolean {
  let bestRi = -1;
  let bestDelta = 0;
  for (let ri = 0; ri < pairLimit; ri++) {
    if (usedRight[ri] !== 0) continue;
    const v = rightBoundary[ri] as number;
    const wUv = edgeWeightBetween(localAdj, u, v);
    const delta = (gains[u] as number) + (gains[v] as number) - 2 * wUv;
    if (delta > bestDelta) {
      bestDelta = delta;
      bestRi = ri;
    }
  }
  if (bestRi < 0) return false;
  const v = rightBoundary[bestRi] as number;
  usedRight[bestRi] = 1;
  side[u] = 1;
  side[v] = 0;
  updateSwapGains(localAdj, side, gains, u, v);
  return true;
}

function updateSwapGains(
  localAdj: readonly AdjEntry[][],
  side: Uint8Array,
  gains: Float64Array,
  u: number,
  v: number,
): void {
  const touched = new Set<number>([u, v]);
  for (const nb of localAdj[u] as AdjEntry[]) touched.add(nb.to);
  for (const nb of localAdj[v] as AdjEntry[]) touched.add(nb.to);
  for (const w of touched) {
    let g = 0;
    const sw = side[w];
    for (const nb of localAdj[w] as AdjEntry[]) {
      g += side[nb.to] === sw ? -nb.weight : nb.weight;
    }
    gains[w] = g;
  }
}

function bisectSubset(
  globalAdj: readonly AdjEntry[][],
  centroids: Float64Array,
  subset: readonly number[],
  leftCount: number,
): [number[], number[]] {
  const localAdj = buildSubgraph(globalAdj, subset);
  const pA = bfsFarthestNode(localAdj, 0);
  const pB = bfsFarthestNode(localAdj, pA);

  const gA = subset[pA] as number;
  const gB = subset[pB] as number;
  const dx = (centroids[gB * 3] as number) - (centroids[gA * 3] as number);
  const dy = (centroids[gB * 3 + 1] as number) - (centroids[gA * 3 + 1] as number);
  const dz = (centroids[gB * 3 + 2] as number) - (centroids[gA * 3 + 2] as number);

  const candidates: Uint8Array[] = [
    growSeedPartition(localAdj, pA, leftCount),
    growSeedPartition(localAdj, pB, leftCount),
    axisProjectionPartition(centroids, subset, dx || 1, dy, dz, leftCount),
    axisProjectionPartition(centroids, subset, 1, 0, 0, leftCount),
    axisProjectionPartition(centroids, subset, 0, 1, 0, leftCount),
    axisProjectionPartition(centroids, subset, 0, 0, 1, leftCount),
  ];

  let bestSide = candidates[0] as Uint8Array;
  let bestCut = Number.POSITIVE_INFINITY;
  for (const cand of candidates) {
    const c = evaluateCutWeight(localAdj, cand);
    if (c < bestCut) {
      bestCut = c;
      bestSide = cand;
    }
  }

  refinePartitionFmSwaps(localAdj, bestSide);

  const left: number[] = [];
  const right: number[] = [];
  for (let i = 0; i < subset.length; i++) {
    if (bestSide[i] === 0) left.push(subset[i] as number);
    else right.push(subset[i] as number);
  }
  return [left, right];
}

export function partitionWeightedGraph(
  graph: WeightedGraphInput,
  minPartSize: number,
  maxPartSize: number,
): number[][] {
  return partitionGraph(graph, minPartSize, maxPartSize);
}

function partitionGraph(
  graph: WeightedGraphInput,
  minPartSize: number,
  maxPartSize: number,
  scanOrder?: ScanOrder,
): number[][] {
  if (graph.nodeCount === 0) return [];
  if (graph.nodeCount <= maxPartSize) {
    return [Array.from({ length: graph.nodeCount }, (_, i) => i)];
  }
  const globalAdj = buildAdjacencyWithSpatialLinks(graph, scanOrder);
  const splitCount = scanOrder ? scanSplitLeftCount : computeSplitLeftCount;
  const out: number[][] = [];
  const stack: number[][] = [Array.from({ length: graph.nodeCount }, (_, i) => i)];

  while (stack.length > 0) {
    const subset = stack.pop() as number[];
    if (subset.length <= maxPartSize) {
      out.push(subset);
      continue;
    }
    const leftCount = splitCount(subset.length, minPartSize, maxPartSize);
    const [left, right] = bisectSubset(globalAdj, graph.centroids, subset, leftCount);
    stack.push(right, left);
  }
  return out;
}

function buildTriangleCentroidsAndEdges(
  indices: Uint32Array,
  posOfVertex: readonly number[],
  posCoords: readonly number[],
): WeightedGraphInput {
  const triCount = indices.length / 3;
  const centroids = new Float64Array(triCount * 3);
  const reverseHalfEdges = new Map<string, number>();
  const edges: WeightedGraphEdge[] = [];

  for (let t = 0; t < triCount; t++) {
    const p0 = posOfVertex[indices[t * 3] as number] as number;
    const p1 = posOfVertex[indices[t * 3 + 1] as number] as number;
    const p2 = posOfVertex[indices[t * 3 + 2] as number] as number;
    centroids[t * 3] =
      ((posCoords[p0 * 3] as number) +
        (posCoords[p1 * 3] as number) +
        (posCoords[p2 * 3] as number)) /
      3;
    centroids[t * 3 + 1] =
      ((posCoords[p0 * 3 + 1] as number) +
        (posCoords[p1 * 3 + 1] as number) +
        (posCoords[p2 * 3 + 1] as number)) /
      3;
    centroids[t * 3 + 2] =
      ((posCoords[p0 * 3 + 2] as number) +
        (posCoords[p1 * 3 + 2] as number) +
        (posCoords[p2 * 3 + 2] as number)) /
      3;

    const ps = [p0, p1, p2];
    for (let e = 0; e < 3; e++) {
      const u = ps[e] as number;
      const v = ps[(e + 1) % 3] as number;
      const rev = reverseHalfEdges.get(`${v}:${u}`);
      if (rev !== undefined && rev !== t) {
        edges.push({ u: rev, v: t, weight: TRIANGLE_SHARED_EDGE_WEIGHT });
      } else {
        reverseHalfEdges.set(`${u}:${v}`, t);
      }
    }
  }
  return { nodeCount: triCount, centroids, edges };
}

function countDistinctVertices(indices: Uint32Array, triIds: readonly number[]): number {
  const set = new Set<number>();
  for (const t of triIds) {
    set.add(indices[t * 3] as number);
    set.add(indices[t * 3 + 1] as number);
    set.add(indices[t * 3 + 2] as number);
  }
  return set.size;
}

/**
 * Partitions a triangle mesh into clusters satisfying `<= maxClusterTriangles` (target `[124, 128]`)
 * and `<= maxClusterVertices` (`256`). Returns lists of triangle indices.
 */
export function partitionTrianglesIntoClusters(
  indices: Uint32Array,
  posOfVertex: readonly number[],
  posCoords: readonly number[],
  minClusterTriangles: number,
  maxClusterTriangles: number,
  maxClusterVertices: number,
): number[][] {
  const graph = buildTriangleCentroidsAndEdges(indices, posOfVertex, posCoords);
  const initial = partitionWeightedGraph(graph, minClusterTriangles, maxClusterTriangles);
  const globalAdj = buildAdjacencyWithSpatialLinks(graph);

  const finalClusters: number[][] = [];
  const queue = [...initial.reverse()];
  while (queue.length > 0) {
    const triIds = queue.pop() as number[];
    if (triIds.length <= 1 || countDistinctVertices(indices, triIds) <= maxClusterVertices) {
      finalClusters.push(triIds);
      continue;
    }
    const half = Math.floor(triIds.length / 2);
    const [left, right] = bisectSubset(globalAdj, graph.centroids, triIds, half);
    queue.push(right, left);
  }
  return finalClusters;
}

export interface ActiveClusterGroupingItem {
  readonly clusterId: number;
  readonly producer: number;
  readonly indices: Uint32Array;
  readonly center: readonly [number, number, number];
}

/**
 * Groups active clusters into replacement groups of size `[minGroupClusters, maxGroupClusters]`
 * (`[8, 32]`), using Section 01 affinity `sharedEdgeCount * (siblings ? 12 : 16) + 4` + spatial `1`.
 */
export function groupActiveClusters(
  active: readonly ActiveClusterGroupingItem[],
  posOfVertex: readonly number[],
  minGroupClusters: number,
  maxGroupClusters: number,
): number[][] {
  if (active.length <= 1) return [];
  if (active.length <= maxGroupClusters) {
    return [Array.from({ length: active.length }, (_, i) => i)];
  }

  return partitionWeightedGraph(
    buildClusterGraph(active, posOfVertex),
    minGroupClusters,
    maxGroupClusters,
  );
}

// Allocate whole parts to either side, with the odd part going right.
function scanSplitLeftCount(size: number, min: number, max: number): number {
  const parts = Math.max(2, Math.round(size / Math.floor((min + max) / 2)));
  return Math.round((size * Math.floor(parts / 2)) / parts);
}

function scanSpatialOrder(
  active: readonly ActiveClusterGroupingItem[],
  domain: AnalyzedTopologyDomain,
) {
  const { boundsMin, boundsMax, pool } = domain;
  const span = Math.max(...boundsMax.map((v, i) => v - (boundsMin[i] as number)));
  const centers = new Float64Array(active.length * 3);
  const keyed = active.map(({ indices }, id) => {
    let code = 0;
    for (let axis = 0; axis < 3; axis++) {
      let low = Infinity,
        high = -Infinity;
      for (const vertex of indices) {
        const v = pool.positions[3 * vertex + axis] as number;
        low = Math.min(low, v);
        high = Math.max(high, v);
      }
      const center = Math.fround((low + high) * 0.5);
      centers[3 * id + axis] = center;
      const cell = (center - (boundsMin[axis] as number)) / span;
      code |= expandBits10(Math.trunc(cell * 1023)) << axis;
    }
    return { id, code };
  });
  return { centers, order: keyed.sort((a, b) => a.code - b.code).map((p) => p.id) };
}

export function groupScanClusters(
  active: readonly ActiveClusterGroupingItem[],
  domain: AnalyzedTopologyDomain,
  minGroupClusters: number,
  maxGroupClusters: number,
): number[][] {
  if (active.length <= maxGroupClusters) return [active.map((_, i) => i)];
  return partitionGraph(
    buildClusterGraph(active, domain.pool.posOfVertex),
    minGroupClusters,
    maxGroupClusters,
    () => scanSpatialOrder(active, domain),
  );
}

function buildClusterGraph(
  active: readonly ActiveClusterGroupingItem[],
  posOfVertex: readonly number[],
): WeightedGraphInput {
  const centroids = new Float64Array(active.length * 3);
  const halfEdgeOwner = new Map<string, number>();
  const sharedCounts = new Map<string, number>();

  for (let ci = 0; ci < active.length; ci++) {
    const item = active[ci] as ActiveClusterGroupingItem;
    centroids[ci * 3] = item.center[0];
    centroids[ci * 3 + 1] = item.center[1];
    centroids[ci * 3 + 2] = item.center[2];

    const idx = item.indices;
    for (let i = 0; i < idx.length; i += 3) {
      const p0 = posOfVertex[idx[i] as number] as number;
      const p1 = posOfVertex[idx[i + 1] as number] as number;
      const p2 = posOfVertex[idx[i + 2] as number] as number;
      const ps = [p0, p1, p2];
      for (let e = 0; e < 3; e++) {
        const u = ps[e] as number;
        const v = ps[(e + 1) % 3] as number;
        const other = halfEdgeOwner.get(`${v}:${u}`);
        // A validated manifold has at most one reverse. Retire even the
        // intra-cluster pairs immediately instead of retaining the full scan.
        if (other !== undefined) halfEdgeOwner.delete(`${v}:${u}`);
        if (other !== undefined && other !== ci) {
          const lo = Math.min(other, ci);
          const hi = Math.max(other, ci);
          const pairKey = `${lo}:${hi}`;
          sharedCounts.set(pairKey, (sharedCounts.get(pairKey) ?? 0) + 1);
        } else if (other === undefined) {
          halfEdgeOwner.set(`${u}:${v}`, ci);
        }
      }
    }
  }

  const edges: WeightedGraphEdge[] = [];
  for (const [pairKey, count] of sharedCounts) {
    const sep = pairKey.indexOf(':');
    const aIdx = Number(pairKey.slice(0, sep));
    const bIdx = Number(pairKey.slice(sep + 1));
    const aProd = (active[aIdx] as ActiveClusterGroupingItem).producer;
    const bProd = (active[bIdx] as ActiveClusterGroupingItem).producer;
    const siblings = aProd !== 0 && aProd === bProd;
    const weight = count * (siblings ? 12 : 16) + 4;
    edges.push({ u: aIdx, v: bIdx, weight });
  }

  return { nodeCount: active.length, centroids, edges };
}
