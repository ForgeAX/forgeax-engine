// O(1) precomputed spatial-error tier proxy for Cluster LOD v2+ CPU cut-reduction (Stage 1B).
// Built once at asset registration time so normal frames can choose power-of-2 capacity tiers
// and estimate submitted triangles without scanning every DAG group and cluster on the CPU.

import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAssetTables,
} from './cluster-lod-types.js';
import { projectClusterLodSphereCpu } from './cluster-lod-wgsl.js';

const MAX_PROXY_SLABS = 8;
const PROXY_ERROR_SAMPLES = 16;

export interface ClusterLodProxySlab {
  readonly sphere: readonly [number, number, number, number];
  /** Indices selected in this slab at each sampled normalized error threshold (`s / k`). */
  readonly indicesBySample: Uint32Array;
  /** Clusters selected in this slab at each sampled normalized error threshold (`s / k`). */
  readonly clustersBySample: Uint32Array;
  /** Dominant LOD level in this slab at each sampled threshold. */
  readonly levelBySample: Uint16Array;
}

export interface ClusterLodAssetTierProxy {
  /** Monotonically non-decreasing error thresholds (`s / k`); sample 0 = 0 (finest), last = +Infinity (coarsest). */
  readonly errorThresholds: Float32Array;
  readonly slabs: readonly ClusterLodProxySlab[];
  readonly finestIndices: number;
  readonly coarsestIndices: number;
  readonly finestClusters: number;
  readonly coarsestClusters: number;
}

export interface ClusterLodFastCutEstimate {
  readonly estimatedSelectedClusters: number;
  readonly estimatedSelectedIndices: number;
  readonly overflow: boolean;
  readonly levelHistogram: number[];
}

function buildSampledErrorThresholds(grpDv: DataView, groupCount: number): Float32Array {
  const thresholds = new Float32Array(PROXY_ERROR_SAMPLES);
  thresholds[0] = 0;
  thresholds[PROXY_ERROR_SAMPLES - 1] = Number.POSITIVE_INFINITY;
  if (groupCount === 0) {
    for (let i = 1; i < PROXY_ERROR_SAMPLES - 1; i++) thresholds[i] = Number.POSITIVE_INFINITY;
    return thresholds;
  }

  let minPos = Number.POSITIVE_INFINITY;
  let maxPos = 0;
  for (let g = 0; g < groupCount; g++) {
    const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    if ((grpDv.getUint32(base + 28, true) & CLUSTER_LOD_GROUP_FLAG_DISABLED) !== 0) continue;
    const err = grpDv.getFloat32(base + 16, true);
    if (err > 0 && Number.isFinite(err)) {
      if (err < minPos) minPos = err;
      if (err > maxPos) maxPos = err;
    }
  }
  if (!Number.isFinite(minPos) || maxPos <= 0) {
    for (let i = 1; i < PROXY_ERROR_SAMPLES - 1; i++) thresholds[i] = i * 1e-4;
    return thresholds;
  }
  const lo = Math.max(1e-7, minPos * 0.5);
  const hi = Math.max(lo * 2, maxPos * 1.15);
  const logRatio = Math.log(hi / lo);
  const interiorCount = PROXY_ERROR_SAMPLES - 2;
  for (let i = 0; i < interiorCount; i++) {
    const frac = interiorCount > 1 ? i / (interiorCount - 1) : 0;
    thresholds[i + 1] = lo * Math.exp(logRatio * frac);
  }
  return thresholds;
}

function resolveSlabAxisBounds(
  clDv: DataView,
  clusterCount: number,
  boundsMin?: readonly [number, number, number],
  boundsMax?: readonly [number, number, number],
): { readonly axis: 0 | 1 | 2; readonly axisMin: number; readonly axisSpan: number } {
  let minX = boundsMin?.[0] ?? Number.POSITIVE_INFINITY;
  let minY = boundsMin?.[1] ?? Number.POSITIVE_INFINITY;
  let minZ = boundsMin?.[2] ?? Number.POSITIVE_INFINITY;
  let maxX = boundsMax?.[0] ?? Number.NEGATIVE_INFINITY;
  let maxY = boundsMax?.[1] ?? Number.NEGATIVE_INFINITY;
  let maxZ = boundsMax?.[2] ?? Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    minX = minY = minZ = Number.POSITIVE_INFINITY;
    maxX = maxY = maxZ = Number.NEGATIVE_INFINITY;
    for (let c = 0; c < clusterCount; c++) {
      const off = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
      const cx = clDv.getFloat32(off + 16, true);
      const cy = clDv.getFloat32(off + 20, true);
      const cz = clDv.getFloat32(off + 24, true);
      minX = Math.min(minX, cx);
      minY = Math.min(minY, cy);
      minZ = Math.min(minZ, cz);
      maxX = Math.max(maxX, cx);
      maxY = Math.max(maxY, cy);
      maxZ = Math.max(maxZ, cz);
    }
  }
  const ex = maxX - minX;
  const ey = maxY - minY;
  const ez = maxZ - minZ;
  const axis: 0 | 1 | 2 = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
  const axisMin = axis === 0 ? minX : axis === 1 ? minY : minZ;
  const axisSpan = Math.max(1e-5, axis === 0 ? ex : axis === 1 ? ey : ez);
  return { axis, axisMin, axisSpan };
}

function buildSlabSpheres(
  slabCount: number,
  sMinX: Float64Array,
  sMinY: Float64Array,
  sMinZ: Float64Array,
  sMaxX: Float64Array,
  sMaxY: Float64Array,
  sMaxZ: Float64Array,
  sMaxR: Float64Array,
): [number, number, number, number][] {
  const spheres: [number, number, number, number][] = [];
  for (let b = 0; b < slabCount; b++) {
    if (!Number.isFinite(sMinX[b] as number)) {
      spheres.push([0, 0, 0, 0]);
      continue;
    }
    const cx = ((sMinX[b] as number) + (sMaxX[b] as number)) * 0.5;
    const cy = ((sMinY[b] as number) + (sMaxY[b] as number)) * 0.5;
    const cz = ((sMinZ[b] as number) + (sMaxZ[b] as number)) * 0.5;
    const hx = ((sMaxX[b] as number) - (sMinX[b] as number)) * 0.5;
    const hy = ((sMaxY[b] as number) - (sMinY[b] as number)) * 0.5;
    const hz = ((sMaxZ[b] as number) - (sMinZ[b] as number)) * 0.5;
    spheres.push([cx, cy, cz, Math.max(sMaxR[b] as number, Math.hypot(hx, hy, hz))]);
  }
  return spheres;
}

function assignClusterSlabs(
  clDv: DataView,
  clusterCount: number,
  boundsMin?: readonly [number, number, number],
  boundsMax?: readonly [number, number, number],
): {
  readonly slabCount: number;
  readonly clusterSlab: Uint8Array;
  readonly spheres: [number, number, number, number][];
} {
  const slabCount =
    clusterCount <= 32 ? 1 : Math.min(MAX_PROXY_SLABS, Math.max(2, Math.ceil(clusterCount / 24)));
  const clusterSlab = new Uint8Array(clusterCount);
  const { axis, axisMin, axisSpan } = resolveSlabAxisBounds(
    clDv,
    clusterCount,
    boundsMin,
    boundsMax,
  );

  const sMinX = new Float64Array(slabCount).fill(Number.POSITIVE_INFINITY);
  const sMinY = new Float64Array(slabCount).fill(Number.POSITIVE_INFINITY);
  const sMinZ = new Float64Array(slabCount).fill(Number.POSITIVE_INFINITY);
  const sMaxX = new Float64Array(slabCount).fill(Number.NEGATIVE_INFINITY);
  const sMaxY = new Float64Array(slabCount).fill(Number.NEGATIVE_INFINITY);
  const sMaxZ = new Float64Array(slabCount).fill(Number.NEGATIVE_INFINITY);
  const sMaxR = new Float64Array(slabCount);

  for (let c = 0; c < clusterCount; c++) {
    const off = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const cx = clDv.getFloat32(off + 16, true);
    const cy = clDv.getFloat32(off + 20, true);
    const cz = clDv.getFloat32(off + 24, true);
    const cr = Math.max(0, clDv.getFloat32(off + 28, true));
    const coord = axis === 0 ? cx : axis === 1 ? cy : cz;
    const raw = Math.floor(((coord - axisMin) / axisSpan) * slabCount);
    const b = Math.min(slabCount - 1, Math.max(0, Number.isFinite(raw) ? raw : 0));
    clusterSlab[c] = b;
    sMinX[b] = Math.min(sMinX[b] as number, cx - cr);
    sMinY[b] = Math.min(sMinY[b] as number, cy - cr);
    sMinZ[b] = Math.min(sMinZ[b] as number, cz - cr);
    sMaxX[b] = Math.max(sMaxX[b] as number, cx + cr);
    sMaxY[b] = Math.max(sMaxY[b] as number, cy + cr);
    sMaxZ[b] = Math.max(sMaxZ[b] as number, cz + cr);
    sMaxR[b] = Math.max(sMaxR[b] as number, cr);
  }

  return {
    slabCount,
    clusterSlab,
    spheres: buildSlabSpheres(slabCount, sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ, sMaxR),
  };
}

/**
 * Builds an O(1) spatial-error tier proxy once when a Cluster LOD asset is registered.
 */
export function buildClusterLodAssetTierProxy(
  tables: ClusterLodAssetTables,
  levelRanges: readonly (readonly [number, number])[],
  groupLevelZeroBased: boolean,
): ClusterLodAssetTierProxy {
  const grpDv = new DataView(
    tables.groupsBytes.buffer,
    tables.groupsBytes.byteOffset,
    tables.groupsBytes.byteLength,
  );
  const clDv = new DataView(
    tables.clustersBytes.buffer,
    tables.clustersBytes.byteOffset,
    tables.clustersBytes.byteLength,
  );
  const inDv = new DataView(
    tables.inputsBytes.buffer,
    tables.inputsBytes.byteOffset,
    tables.inputsBytes.byteLength,
  );

  const errorThresholds = buildSampledErrorThresholds(grpDv, tables.groupCount);
  const { slabCount, clusterSlab, spheres } = assignClusterSlabs(
    clDv,
    tables.clusterCount,
    tables.boundsMin,
    tables.boundsMax,
  );

  const slabs: ClusterLodProxySlab[] = Array.from({ length: slabCount }, (_, b) => ({
    sphere: spheres[b] as [number, number, number, number],
    indicesBySample: new Uint32Array(PROXY_ERROR_SAMPLES),
    clustersBySample: new Uint32Array(PROXY_ERROR_SAMPLES),
    levelBySample: new Uint16Array(PROXY_ERROR_SAMPLES),
  }));

  const accept = new Uint8Array(tables.groupCount + 2);
  let finestIndices = 0;
  let coarsestIndices = 0;
  let finestClusters = 0;
  let coarsestClusters = 0;

  for (let s = 0; s < PROXY_ERROR_SAMPLES; s++) {
    const thresh = errorThresholds[s] as number;
    accept.fill(0);
    accept[0] = 1;
    for (const [firstGroup, count] of levelRanges) {
      for (let idx = 0; idx < count; idx++) {
        const g = firstGroup + idx;
        const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
        let priorOk = (grpDv.getUint32(base + 28, true) & CLUSTER_LOD_GROUP_FLAG_DISABLED) === 0;
        const inFirst = grpDv.getUint32(base + 20, true);
        const inCount = grpDv.getUint32(base + 24, true);
        for (let i = 0; priorOk && i < inCount; i++) {
          const cid = inDv.getUint32((inFirst + i) * 4, true);
          const prod = clDv.getUint32(cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES, true);
          if (accept[prod] === 0) priorOk = false;
        }
        if (!priorOk) continue;
        const err = grpDv.getFloat32(base + 16, true);
        if (thresh > err) accept[g + 1] = 1;
      }
    }

    let sampleIndices = 0;
    let sampleClusters = 0;
    const slabLevelSum = new Uint32Array(slabCount);
    for (let c = 0; c < tables.clusterCount; c++) {
      const base = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
      const prod = clDv.getUint32(base, true);
      const cons = clDv.getUint32(base + 4, true);
      if (accept[prod] === 0 || accept[cons] !== 0) continue;
      const idxCount = clDv.getUint32(base + 12, true);
      const b = clusterSlab[c] as number;
      const slab = slabs[b] as ClusterLodProxySlab;
      slab.indicesBySample[s] = (slab.indicesBySample[s] as number) + idxCount;
      slab.clustersBySample[s] = (slab.clustersBySample[s] as number) + 1;
      let lvl = 0;
      if (prod > 0) {
        const rawLvl =
          grpDv.getUint32((prod - 1) * CLUSTER_LOD_GROUP_STRIDE_BYTES + 28, true) & 0xffff;
        lvl = groupLevelZeroBased ? rawLvl + 1 : rawLvl;
      }
      slabLevelSum[b] = (slabLevelSum[b] as number) + lvl;
      sampleIndices += idxCount;
      sampleClusters += 1;
    }
    for (let b = 0; b < slabCount; b++) {
      const slab = slabs[b];
      const cnt = slab?.clustersBySample[s] ?? 0;
      if (cnt > 0 && slab !== undefined) {
        slab.levelBySample[s] = Math.round((slabLevelSum[b] as number) / cnt);
      }
    }
    if (s === 0) {
      finestIndices = sampleIndices;
      finestClusters = sampleClusters;
    }
    if (s === PROXY_ERROR_SAMPLES - 1) {
      coarsestIndices = sampleIndices;
      coarsestClusters = sampleClusters;
    }
  }

  return {
    errorThresholds,
    slabs,
    finestIndices,
    coarsestIndices,
    finestClusters,
    coarsestClusters,
  };
}

function findThresholdBucket(thresholds: Float32Array, normalizedScale: number): number {
  if (normalizedScale <= 0) return 0;
  // Return the largest sample index i with thresholds[i] <= normalizedScale (conservative:
  // using a slightly smaller threshold selects a finer/larger cut, preventing under-allocation).
  let lo = 0;
  let hi = thresholds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if ((thresholds[mid] as number) <= normalizedScale) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Estimates selected clusters & indices in O(slabCount <= 8) sphere projections without
 * walking the full DAG group/cluster tables on CPU.
 */
export function estimateInstanceCutFromTierProxy(
  proxy: ClusterLodAssetTierProxy,
  maxLodLevel: number,
  world: Float32Array,
  worldOff: number,
  camOrigin: readonly [number, number, number],
  camForward: readonly [number, number, number],
  uniformScale: number,
  near: number,
  isOrtho: boolean,
  viewLodScale: number,
  capacity: number,
  overrideProjectedScale: number,
): ClusterLodFastCutEstimate {
  const k = overrideProjectedScale > 0 ? 1.0 : Math.fround(viewLodScale * uniformScale);
  const invK = k > 1e-12 ? 1.0 / k : Number.POSITIVE_INFINITY;
  const hist = new Array<number>(maxLodLevel + 1).fill(0);
  let estimatedSelectedClusters = 0;
  let estimatedSelectedIndices = 0;

  for (let b = 0; b < proxy.slabs.length; b++) {
    const slab = proxy.slabs[b] as ClusterLodProxySlab;
    if (slab.sphere[3] <= 0 && slab.indicesBySample[0] === 0) continue;
    const sc = projectClusterLodSphereCpu(
      [slab.sphere[0], slab.sphere[1], slab.sphere[2]],
      slab.sphere[3],
      world,
      worldOff,
      camOrigin,
      camForward,
      uniformScale,
      near,
      isOrtho,
      overrideProjectedScale,
    );
    const normScale = Math.fround(sc[0]) * invK;
    const sampleIdx = findThresholdBucket(proxy.errorThresholds, normScale);
    const idxCount = slab.indicesBySample[sampleIdx] as number;
    const clCount = slab.clustersBySample[sampleIdx] as number;
    estimatedSelectedIndices += idxCount;
    estimatedSelectedClusters += clCount;
    const lvl = Math.min(maxLodLevel, slab.levelBySample[sampleIdx] as number);
    hist[lvl] = (hist[lvl] ?? 0) + clCount;
  }

  const overflow = estimatedSelectedIndices > capacity;
  return {
    estimatedSelectedClusters: overflow ? 0 : estimatedSelectedClusters,
    estimatedSelectedIndices: overflow ? 0 : estimatedSelectedIndices,
    overflow,
    levelHistogram: overflow ? hist.fill(0) : hist,
  };
}
