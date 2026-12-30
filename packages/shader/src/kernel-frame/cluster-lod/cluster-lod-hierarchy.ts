// Spatial BVH hierarchy builder, 16-byte visible-cluster record contract, and exact CPU
// reference filter (Stage 1C / T04) for GPU-Driven Cluster LOD traversal pruning.
//
// Invariant (T04): The replacement DAG still evaluates all groups so cross-node sibling
// dependencies (P, Q sharing a producer/consumer group in different BVH nodes, or disabled
// upstream groups) remain 100% identical to V2. Each BVH node carries:
// - Tight local AABB (`boundsMin`, `boundsMax`) for frustum / HZB visibility culling.
// - Conservative `lodSphere` enclosing producers and the full dependency closure of consumers,
//   plus `minLodError` and `maxParentError` (set to +Infinity when any cluster's consumer
//   cannot be accepted due to root status or a disabled upstream dependency).

import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAssetTables,
} from './cluster-lod-types.js';
import { projectClusterLodSphereCpu } from './cluster-lod-wgsl.js';

/** 64 bytes (4 x vec4) per BVH node in GPU storage buffer. */
export const CLUSTER_LOD_HIERARCHY_NODE_STRIDE_BYTES = 64;
/** 16 bytes (4 x u32: cid, inst, firstIndex, indexCount) per compact visible cluster record. */
export const CLUSTER_LOD_VISIBLE_RECORD_BYTES = 16;
/** Sentinel representing unbounded error (root cluster or disabled consumer dependency). */
export const CLUSTER_LOD_INFINITE_ERROR = 1e30;

const MAX_LEAF_CLUSTERS = 16;

export interface ClusterLodHierarchyData {
  readonly nodeCount: number;
  readonly leafClusterCount: number;
  readonly maxClusterIndices: number;
  readonly nodesBytes: Uint8Array;
  readonly leafClusterIds: Uint32Array;
}

interface BuildClusterEntry {
  readonly cid: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cr: number;
  readonly minLodError: number;
  readonly maxParentError: number;
  readonly lodSphere: readonly [number, number, number, number];
}

function mergeSphere(
  a: [number, number, number, number],
  bx: number,
  by: number,
  bz: number,
  br: number,
): void {
  if (a[3] < 0) {
    a[0] = bx;
    a[1] = by;
    a[2] = bz;
    a[3] = Math.max(0, br);
    return;
  }
  const dx = bx - a[0];
  const dy = by - a[1];
  const dz = bz - a[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist + br <= a[3]) return;
  if (dist + a[3] <= br) {
    a[0] = bx;
    a[1] = by;
    a[2] = bz;
    a[3] = Math.max(0, br);
    return;
  }
  const newR = (dist + a[3] + br) * 0.5;
  const t = dist > 1e-12 ? (newR - a[3]) / dist : 0;
  a[0] += dx * t;
  a[1] += dy * t;
  a[2] += dz * t;
  a[3] = newR;
}

/**
 * Computes which groups can EVER be accepted given static `DISABLED` flags and DAG input dependencies.
 * Index 0 (finest producer sentinel) is always acceptable; index `g + 1` corresponds to group `g`.
 */
export function computeGroupAcceptability(
  tables: ClusterLodAssetTables,
  levelRanges: readonly (readonly [number, number])[],
): Uint8Array {
  return propagateGroupConstraints(tables, levelRanges);
}

/**
 * Orthographic projected edge scale is one for every group in an instance.
 * At positive k, all ancestors pass iff 1 > k * max(error in the dependency
 * closure). Keep the strict product comparison, including exact equality.
 * -1 excludes disabled chains and the beyond-root sentinel even at k = 0.
 */
export function buildOrthographicGroupErrors(
  tables: ClusterLodAssetTables,
  levelRanges: readonly (readonly [number, number])[],
): Float32Array {
  const errors = new Float32Array(tables.groupCount + 2).fill(-1);
  errors[0] = 0;
  propagateGroupConstraints(tables, levelRanges, errors);
  return errors;
}

type LodSphere = [number, number, number, number];

function groupSphere(groups: DataView, base: number): LodSphere {
  return [
    groups.getFloat32(base, true),
    groups.getFloat32(base + 4, true),
    groups.getFloat32(base + 8, true),
    Math.max(0, groups.getFloat32(base + 12, true)),
  ];
}

function propagateGroupConstraints(
  tables: ClusterLodAssetTables,
  levelRanges: readonly (readonly [number, number])[],
  errors?: Float32Array,
  spheres?: LodSphere[],
): Uint8Array {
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
  const possible = new Uint8Array(tables.groupCount + 2);
  possible[0] = 1;
  for (const [firstGroup, count] of levelRanges) {
    for (let i = 0; i < count; i++) {
      const g = firstGroup + i;
      const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
      const sphere = spheres && groupSphere(grpDv, base);
      let error = errors ? grpDv.getFloat32(base + 16, true) : 0;
      let ok = (grpDv.getUint32(base + 28, true) & CLUSTER_LOD_GROUP_FLAG_DISABLED) === 0;
      const inFirst = grpDv.getUint32(base + 20, true);
      const inCount = grpDv.getUint32(base + 24, true);
      for (let k = 0; ok && k < inCount; k++) {
        const cid = inDv.getUint32((inFirst + k) * 4, true);
        if (cid >= tables.clusterCount) {
          ok = false;
          break;
        }
        const prod = clDv.getUint32(cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES, true);
        if (possible[prod] !== 1) {
          ok = false;
          break;
        }
        if (errors) error = Math.max(error, errors[prod] as number);
        const dependency = spheres?.[prod];
        if (sphere && dependency) mergeSphere(sphere, ...dependency);
      }
      if (ok) {
        possible[g + 1] = 1;
        if (errors) errors[g + 1] = error;
        if (spheres && sphere) spheres[g + 1] = sphere;
      }
    }
  }
  return possible;
}

/**
 * Builds a flat binary spatial BVH over all potentially-emittable clusters in an asset.
 */
export function buildClusterLodHierarchy(
  tables: ClusterLodAssetTables,
  levelRanges: readonly (readonly [number, number])[],
): ClusterLodHierarchyData {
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
  // A consumer can only replace its inputs if every prerequisite passes.
  // Include prerequisites outside this subtree in its coarse rejection bound.
  const errors = new Float32Array(tables.groupCount + 2);
  const spheres: LodSphere[] = [];
  const possible = propagateGroupConstraints(tables, levelRanges, errors, spheres);

  const entries: BuildClusterEntry[] = [];
  let maxClusterIndices = 0;
  for (let cid = 0; cid < tables.clusterCount; cid++) {
    const base = cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const prod = clDv.getUint32(base, true);
    const cons = clDv.getUint32(base + 4, true);
    const idxCount = clDv.getUint32(base + 12, true);
    if (idxCount > maxClusterIndices) maxClusterIndices = idxCount;
    // Skip clusters whose producer group can never be accepted
    if (prod > tables.groupCount + 1 || possible[prod] === 0) continue;

    const cx = clDv.getFloat32(base + 16, true);
    const cy = clDv.getFloat32(base + 20, true);
    const cz = clDv.getFloat32(base + 24, true);
    const cr = Math.max(0, clDv.getFloat32(base + 28, true));

    const lodSphere: [number, number, number, number] = [cx, cy, cz, cr];
    let minLodError = 0;
    if (prod > 0 && prod - 1 < tables.groupCount) {
      const gb = (prod - 1) * CLUSTER_LOD_GROUP_STRIDE_BYTES;
      minLodError = Math.max(0, grpDv.getFloat32(gb + 16, true));
      mergeSphere(
        lodSphere,
        grpDv.getFloat32(gb, true),
        grpDv.getFloat32(gb + 4, true),
        grpDv.getFloat32(gb + 8, true),
        Math.max(0, grpDv.getFloat32(gb + 12, true)),
      );
    }

    let maxParentError = CLUSTER_LOD_INFINITE_ERROR;
    if (cons > 0 && cons - 1 < tables.groupCount && possible[cons] !== 0) {
      maxParentError = errors[cons] as number;
      mergeSphere(lodSphere, ...(spheres[cons] as LodSphere));
    }

    entries.push({
      cid,
      cx,
      cy,
      cz,
      cr,
      minLodError,
      maxParentError,
      lodSphere,
    });
  }

  if (entries.length === 0) {
    const emptyNodes = new Uint8Array(CLUSTER_LOD_HIERARCHY_NODE_STRIDE_BYTES);
    const dv = new DataView(emptyNodes.buffer);
    dv.setUint32(56, 1, true); // isLeaf = 1, count = 0
    return {
      nodeCount: 1,
      leafClusterCount: 0,
      maxClusterIndices,
      nodesBytes: emptyNodes,
      leafClusterIds: new Uint32Array(0),
    };
  }

  interface TempNode {
    lodSphere: [number, number, number, number];
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
    minLodError: number;
    maxParentError: number;
    first: number;
    count: number;
    isLeaf: boolean;
  }

  const nodes: TempNode[] = [];
  const leafClusterIds = new Uint32Array(entries.length);
  let leafWrite = 0;

  const accumulateNodeBounds = (
    node: TempNode,
    start: number,
    end: number,
  ): readonly [number, number, number] => {
    let cMinX = Number.POSITIVE_INFINITY;
    let cMinY = Number.POSITIVE_INFINITY;
    let cMinZ = Number.POSITIVE_INFINITY;
    let cMaxX = Number.NEGATIVE_INFINITY;
    let cMaxY = Number.NEGATIVE_INFINITY;
    let cMaxZ = Number.NEGATIVE_INFINITY;
    for (let i = start; i < end; i++) {
      const e = entries[i] as BuildClusterEntry;
      node.minX = Math.min(node.minX, e.cx - e.cr);
      node.minY = Math.min(node.minY, e.cy - e.cr);
      node.minZ = Math.min(node.minZ, e.cz - e.cr);
      node.maxX = Math.max(node.maxX, e.cx + e.cr);
      node.maxY = Math.max(node.maxY, e.cy + e.cr);
      node.maxZ = Math.max(node.maxZ, e.cz + e.cr);
      cMinX = Math.min(cMinX, e.cx);
      cMinY = Math.min(cMinY, e.cy);
      cMinZ = Math.min(cMinZ, e.cz);
      cMaxX = Math.max(cMaxX, e.cx);
      cMaxY = Math.max(cMaxY, e.cy);
      cMaxZ = Math.max(cMaxZ, e.cz);
      node.minLodError = Math.min(node.minLodError, e.minLodError);
      node.maxParentError = Math.max(node.maxParentError, e.maxParentError);
      mergeSphere(node.lodSphere, e.lodSphere[0], e.lodSphere[1], e.lodSphere[2], e.lodSphere[3]);
    }
    return [cMaxX - cMinX, cMaxY - cMinY, cMaxZ - cMinZ];
  };

  const buildRec = (start: number, end: number): number => {
    const nodeIdx = nodes.length;
    const node: TempNode = {
      lodSphere: [0, 0, 0, -1],
      minX: Number.POSITIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      minZ: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY,
      maxZ: Number.NEGATIVE_INFINITY,
      minLodError: Number.POSITIVE_INFINITY,
      maxParentError: 0,
      first: 0,
      count: 0,
      isLeaf: false,
    };
    nodes.push(node);

    const [ex, ey, ez] = accumulateNodeBounds(node, start, end);
    const count = end - start;
    if (count <= MAX_LEAF_CLUSTERS) {
      node.isLeaf = true;
      node.first = leafWrite;
      node.count = count;
      for (let i = start; i < end; i++) {
        leafClusterIds[leafWrite++] = (entries[i] as BuildClusterEntry).cid;
      }
      return nodeIdx;
    }

    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const slice = entries.slice(start, end);
    slice.sort((a, b) => (axis === 0 ? a.cx - b.cx : axis === 1 ? a.cy - b.cy : a.cz - b.cz));
    for (let i = 0; i < slice.length; i++) {
      entries[start + i] = slice[i] as BuildClusterEntry;
    }

    const mid = start + (count >>> 1);
    node.isLeaf = false;
    node.first = buildRec(start, mid);
    node.count = buildRec(mid, end);
    return nodeIdx;
  };

  buildRec(0, entries.length);

  const nodesBytes = new Uint8Array(nodes.length * CLUSTER_LOD_HIERARCHY_NODE_STRIDE_BYTES);
  const dv = new DataView(nodesBytes.buffer);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i] as TempNode;
    const off = i * CLUSTER_LOD_HIERARCHY_NODE_STRIDE_BYTES;
    dv.setFloat32(off + 0, n.lodSphere[0], true);
    dv.setFloat32(off + 4, n.lodSphere[1], true);
    dv.setFloat32(off + 8, n.lodSphere[2], true);
    dv.setFloat32(off + 12, Math.max(0, n.lodSphere[3]), true);
    dv.setFloat32(off + 16, n.minX, true);
    dv.setFloat32(off + 20, n.minY, true);
    dv.setFloat32(off + 24, n.minZ, true);
    dv.setFloat32(off + 28, Number.isFinite(n.minLodError) ? n.minLodError : 0, true);
    dv.setFloat32(off + 32, n.maxX, true);
    dv.setFloat32(off + 36, n.maxY, true);
    dv.setFloat32(off + 40, n.maxZ, true);
    dv.setFloat32(
      off + 44,
      Number.isFinite(n.maxParentError) ? n.maxParentError : CLUSTER_LOD_INFINITE_ERROR,
      true,
    );
    dv.setUint32(off + 48, n.first >>> 0, true);
    dv.setUint32(off + 52, n.count >>> 0, true);
    dv.setUint32(off + 56, n.isLeaf ? 1 : 0, true);
    dv.setUint32(off + 60, 0, true);
  }

  return {
    nodeCount: nodes.length,
    leafClusterCount: leafWrite,
    maxClusterIndices,
    nodesBytes,
    leafClusterIds,
  };
}

export function testLocalAabbAgainstFrustumCpu(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  world: Float32Array,
  worldOff: number,
  frustumPlanes: Float32Array,
): boolean {
  const m0 = world[worldOff + 0] ?? 1;
  const m1 = world[worldOff + 1] ?? 0;
  const m2 = world[worldOff + 2] ?? 0;
  const m4 = world[worldOff + 4] ?? 0;
  const m5 = world[worldOff + 5] ?? 1;
  const m6 = world[worldOff + 6] ?? 0;
  const m8 = world[worldOff + 8] ?? 0;
  const m9 = world[worldOff + 9] ?? 0;
  const m10 = world[worldOff + 10] ?? 1;
  const m12 = world[worldOff + 12] ?? 0;
  const m13 = world[worldOff + 13] ?? 0;
  const m14 = world[worldOff + 14] ?? 0;

  const lcx = (minX + maxX) * 0.5;
  const lcy = (minY + maxY) * 0.5;
  const lcz = (minZ + maxZ) * 0.5;
  const ehx = (maxX - minX) * 0.5;
  const ehy = (maxY - minY) * 0.5;
  const ehz = (maxZ - minZ) * 0.5;

  const wcx = m0 * lcx + m4 * lcy + m8 * lcz + m12;
  const wcy = m1 * lcx + m5 * lcy + m9 * lcz + m13;
  const wcz = m2 * lcx + m6 * lcy + m10 * lcz + m14;

  const wex = Math.abs(m0) * ehx + Math.abs(m4) * ehy + Math.abs(m8) * ehz;
  const wey = Math.abs(m1) * ehx + Math.abs(m5) * ehy + Math.abs(m9) * ehz;
  const wez = Math.abs(m2) * ehx + Math.abs(m6) * ehy + Math.abs(m10) * ehz;

  for (let p = 0; p < 6; p++) {
    const a = frustumPlanes[p * 4 + 0] ?? 0;
    const b = frustumPlanes[p * 4 + 1] ?? 0;
    const c = frustumPlanes[p * 4 + 2] ?? 0;
    const d = frustumPlanes[p * 4 + 3] ?? 0;
    const dist = a * wcx + b * wcy + c * wcz + d;
    const r = Math.abs(a) * wex + Math.abs(b) * wey + Math.abs(c) * wez;
    if (dist + r < 0) return false;
  }
  return true;
}

export function testLocalSphereAgainstFrustumCpu(
  lx: number,
  ly: number,
  lz: number,
  lr: number,
  world: Float32Array,
  worldOff: number,
  uniformScale: number,
  frustumPlanes: Float32Array,
): boolean {
  const wx =
    (world[worldOff + 0] ?? 1) * lx +
    (world[worldOff + 4] ?? 0) * ly +
    (world[worldOff + 8] ?? 0) * lz +
    (world[worldOff + 12] ?? 0);
  const wy =
    (world[worldOff + 1] ?? 0) * lx +
    (world[worldOff + 5] ?? 1) * ly +
    (world[worldOff + 9] ?? 0) * lz +
    (world[worldOff + 13] ?? 0);
  const wz =
    (world[worldOff + 2] ?? 0) * lx +
    (world[worldOff + 6] ?? 0) * ly +
    (world[worldOff + 10] ?? 1) * lz +
    (world[worldOff + 14] ?? 0);
  const wr = Math.max(0, lr * uniformScale);
  for (let p = 0; p < 6; p++) {
    const a = frustumPlanes[p * 4 + 0] ?? 0;
    const b = frustumPlanes[p * 4 + 1] ?? 0;
    const c = frustumPlanes[p * 4 + 2] ?? 0;
    const d = frustumPlanes[p * 4 + 3] ?? 0;
    if (a * wx + b * wy + c * wz + d + wr < 0) return false;
  }
  return true;
}

export interface ClusterLodHierarchyCpuResult {
  readonly visibleClusterIds: number[];
  readonly visitedNodes: number;
  readonly candidateClusters: number;
  readonly queueOverflow: boolean;
}

function nodePassesHierarchyCpuPredicates(
  nodeDv: DataView,
  off: number,
  world: Float32Array,
  worldOff: number,
  frustumPlanes: Float32Array | undefined,
  camOrigin: readonly [number, number, number],
  camForward: readonly [number, number, number],
  uniformScale: number,
  near: number,
  isOrthographic: boolean,
  overrideScale: number,
  k: number,
): boolean {
  if (
    frustumPlanes !== undefined &&
    !testLocalAabbAgainstFrustumCpu(
      nodeDv.getFloat32(off + 16, true),
      nodeDv.getFloat32(off + 20, true),
      nodeDv.getFloat32(off + 24, true),
      nodeDv.getFloat32(off + 32, true),
      nodeDv.getFloat32(off + 36, true),
      nodeDv.getFloat32(off + 40, true),
      world,
      worldOff,
      frustumPlanes,
    )
  ) {
    return false;
  }
  const [sMin, sMax] = projectClusterLodSphereCpu(
    [
      nodeDv.getFloat32(off + 0, true),
      nodeDv.getFloat32(off + 4, true),
      nodeDv.getFloat32(off + 8, true),
    ],
    nodeDv.getFloat32(off + 12, true),
    world,
    worldOff,
    camOrigin,
    camForward,
    uniformScale,
    near,
    isOrthographic,
    overrideScale,
  );
  const minLodErr = nodeDv.getFloat32(off + 28, true);
  const maxParentErr = nodeDv.getFloat32(off + 44, true);
  return sMin <= k * maxParentErr && sMax >= k * minLodErr;
}

function collectLeafVisibleClustersCpu(
  hierarchy: ClusterLodHierarchyData,
  tables: ClusterLodAssetTables,
  clDv: DataView,
  accept: Uint8Array,
  world: Float32Array,
  worldOff: number,
  uniformScale: number,
  frustumPlanes: Float32Array | undefined,
  first: number,
  count: number,
  maxVisible: number,
  visibleClusterIds: number[],
): { readonly candidateClusters: number; readonly overflow: boolean } {
  let candidateClusters = 0;
  for (let i = 0; i < count; i++) {
    const cid = hierarchy.leafClusterIds[first + i];
    if (cid === undefined || cid >= tables.clusterCount) continue;
    candidateClusters++;
    const cOff = cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const prod = clDv.getUint32(cOff, true);
    const cons = clDv.getUint32(cOff + 4, true);
    if (accept[prod] === 0 || accept[cons] !== 0) continue;
    if (
      frustumPlanes !== undefined &&
      !testLocalSphereAgainstFrustumCpu(
        clDv.getFloat32(cOff + 16, true),
        clDv.getFloat32(cOff + 20, true),
        clDv.getFloat32(cOff + 24, true),
        clDv.getFloat32(cOff + 28, true),
        world,
        worldOff,
        uniformScale,
        frustumPlanes,
      )
    ) {
      continue;
    }
    if (visibleClusterIds.length >= maxVisible) {
      return { candidateClusters, overflow: true };
    }
    visibleClusterIds.push(cid);
  }
  return { candidateClusters, overflow: false };
}

/**
 * Exact CPU mirror of `cs_cluster_lod_traverse` for T04 verification against GPU traversal.
 */
export function evaluateClusterLodHierarchyFilterCpu(args: {
  readonly tables: ClusterLodAssetTables;
  readonly hierarchy: ClusterLodHierarchyData;
  readonly accept: Uint8Array;
  readonly world: Float32Array;
  readonly worldOffset?: number | undefined;
  readonly camOrigin: readonly [number, number, number];
  readonly camForward: readonly [number, number, number];
  readonly uniformScale: number;
  readonly near: number;
  readonly isOrthographic: boolean;
  readonly viewLodScale: number;
  readonly overrideProjectedScale?: number | undefined;
  readonly frustumPlanes?: Float32Array | undefined;
  readonly maxVisibleClusters?: number | undefined;
}): ClusterLodHierarchyCpuResult {
  const { tables, hierarchy, accept, world } = args;
  const worldOff = args.worldOffset ?? 0;
  const overrideScale = args.overrideProjectedScale ?? 0;
  const k = overrideScale > 0 ? 1.0 : Math.fround(args.viewLodScale * args.uniformScale);
  const activeFrustum = overrideScale <= 0 ? args.frustumPlanes : undefined;
  const maxVisible = args.maxVisibleClusters ?? tables.clusterCount;

  const nodeDv = new DataView(
    hierarchy.nodesBytes.buffer,
    hierarchy.nodesBytes.byteOffset,
    hierarchy.nodesBytes.byteLength,
  );
  const clDv = new DataView(
    tables.clustersBytes.buffer,
    tables.clustersBytes.byteOffset,
    tables.clustersBytes.byteLength,
  );

  const visibleClusterIds: number[] = [];
  let visitedNodes = 0;
  let candidateClusters = 0;
  const stack: number[] = hierarchy.nodeCount > 0 ? [0] : [];

  while (stack.length > 0) {
    const nodeIdx = stack.pop() as number;
    if (nodeIdx >= hierarchy.nodeCount) continue;
    visitedNodes++;
    const off = nodeIdx * CLUSTER_LOD_HIERARCHY_NODE_STRIDE_BYTES;
    if (
      !nodePassesHierarchyCpuPredicates(
        nodeDv,
        off,
        world,
        worldOff,
        activeFrustum,
        args.camOrigin,
        args.camForward,
        args.uniformScale,
        args.near,
        args.isOrthographic,
        overrideScale,
        k,
      )
    ) {
      continue;
    }
    const first = nodeDv.getUint32(off + 48, true);
    const count = nodeDv.getUint32(off + 52, true);
    const isLeaf = nodeDv.getUint32(off + 56, true) !== 0;
    if (!isLeaf) {
      if (count < hierarchy.nodeCount) stack.push(count);
      if (first < hierarchy.nodeCount) stack.push(first);
      continue;
    }
    const leafRes = collectLeafVisibleClustersCpu(
      hierarchy,
      tables,
      clDv,
      accept,
      world,
      worldOff,
      args.uniformScale,
      activeFrustum,
      first,
      count,
      maxVisible,
      visibleClusterIds,
    );
    candidateClusters += leafRes.candidateClusters;
    if (leafRes.overflow) {
      return { visibleClusterIds: [], visitedNodes, candidateClusters, queueOverflow: true };
    }
  }

  return { visibleClusterIds, visitedNodes, candidateClusters, queueOverflow: false };
}
