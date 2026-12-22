import { describe, expect, it } from 'vitest';
import { buildClusterLodRayTracingProxy } from '../cluster-lod-rt-proxy.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_LEVEL_STRIDE_BYTES,
  type ClusterLodAssetTables,
  type ClusterLodMaterialRangeItem,
} from '../cluster-lod-types.js';

interface TestClusterSpec {
  prod: number;
  cons: number;
  tris: readonly (readonly [number, number, number])[];
  matRanges?: readonly ClusterLodMaterialRangeItem[];
}

interface TestGroupSpec {
  error: number;
  inputs: readonly number[];
  disabled?: boolean;
}

function buildSyntheticDag(
  levels: readonly (readonly [number, number])[],
  groups: readonly TestGroupSpec[],
  clusters: readonly TestClusterSpec[],
  fallbackIndices: Uint32Array,
  extra?: Partial<ClusterLodAssetTables>,
): ClusterLodAssetTables {
  const levelsBytes = new Uint8Array(levels.length * CLUSTER_LOD_LEVEL_STRIDE_BYTES);
  const lvlDv = new DataView(levelsBytes.buffer);
  for (let l = 0; l < levels.length; l++) {
    const level = levels[l];
    if (!level) continue;
    lvlDv.setUint32(l * 8, level[0], true);
    lvlDv.setUint32(l * 8 + 4, level[1], true);
  }

  const inputIds: number[] = [];
  const groupsBytes = new Uint8Array(groups.length * CLUSTER_LOD_GROUP_STRIDE_BYTES);
  const grpDv = new DataView(groupsBytes.buffer);
  for (let g = 0; g < groups.length; g++) {
    const spec = groups[g];
    if (!spec) continue;
    const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    grpDv.setFloat32(base + 12, 1.0, true); // radius
    grpDv.setFloat32(base + 16, spec.error, true);
    grpDv.setUint32(base + 20, inputIds.length, true);
    grpDv.setUint32(base + 24, spec.inputs.length, true);
    grpDv.setUint32(base + 28, spec.disabled ? CLUSTER_LOD_GROUP_FLAG_DISABLED : 0, true);
    for (const cid of spec.inputs) inputIds.push(cid);
  }
  const inputsBytes = new Uint8Array(new Uint32Array(inputIds).buffer);

  const allIndices: number[] = [];
  const clustersBytes = new Uint8Array(clusters.length * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const clDv = new DataView(clustersBytes.buffer);
  let hasMatRanges = false;
  const clusterMaterialRanges: (readonly ClusterLodMaterialRangeItem[])[] = [];
  for (let c = 0; c < clusters.length; c++) {
    const spec = clusters[c];
    if (!spec) continue;
    const base = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const first = allIndices.length;
    for (const tri of spec.tris) {
      allIndices.push(tri[0], tri[1], tri[2]);
    }
    const count = spec.tris.length * 3;
    clDv.setUint32(base, spec.prod, true);
    clDv.setUint32(base + 4, spec.cons, true);
    clDv.setUint32(base + 8, first, true);
    clDv.setUint32(base + 12, count, true);
    clDv.setFloat32(base + 28, 1.0, true);
    if (spec.matRanges) {
      hasMatRanges = true;
      clusterMaterialRanges.push(spec.matRanges);
    }
  }

  return {
    groupCount: groups.length,
    levelCount: levels.length,
    clusterCount: clusters.length,
    inputCount: inputIds.length,
    vertexCount: 64,
    groupsBytes,
    levelsBytes,
    clustersBytes,
    inputsBytes,
    indices: new Uint32Array(allIndices),
    fallbackIndices,
    ...(hasMatRanges ? { clusterMaterialRanges } : {}),
    ...extra,
  };
}

function makeTris(start: number, count: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    out.push([start + i, start + i + 1, start + i + 2]);
  }
  return out;
}

describe('buildClusterLodRayTracingProxy', () => {
  // 3-level DAG:
  //   Base clusters c0 (4 tris) + c1 (4 tris) + c2 (4 tris) + c3 (4 tris) = 16 tris
  //   Group 0 (err=0.1) merges c0, c1 -> c4 (4 tris)
  //   Group 1 (err=0.2) merges c2, c3 -> c5 (4 tris)
  //   Group 2 (err=0.5) merges c4, c5 -> c6 (4 tris, root)
  const buildThreeLevelTables = (disableGroup1 = false) => {
    const fb = new Uint32Array(16 * 3);
    for (let i = 0; i < fb.length; i++) fb[i] = i % 32;
    return buildSyntheticDag(
      [
        [0, 2],
        [2, 1],
      ],
      [
        { error: 0.1, inputs: [0, 1] },
        { error: 0.2, inputs: [2, 3], disabled: disableGroup1 },
        { error: 0.5, inputs: [4, 5] },
      ],
      [
        { prod: 0, cons: 1, tris: makeTris(0, 4) },
        { prod: 0, cons: 1, tris: makeTris(4, 4) },
        { prod: 0, cons: 2, tris: makeTris(8, 4) },
        { prod: 0, cons: 2, tris: makeTris(12, 4) },
        { prod: 1, cons: 3, tris: makeTris(20, 4) },
        { prod: 2, cons: 3, tris: makeTris(24, 4) },
        { prod: 3, cons: 0, tris: makeTris(30, 4) },
      ],
      fb,
    );
  };

  it('passes through fallbackIndices directly when within triangle budget', () => {
    const tables = buildThreeLevelTables();
    const proxy = buildClusterLodRayTracingProxy(tables, 16);
    expect(proxy.usedCoarseCut).toBe(false);
    expect(proxy.indices).toBe(tables.fallbackIndices);
    expect(proxy.triangleCount).toBe(16);
    expect(proxy.sourceTriangleCount).toBe(16);
  });

  it('selects the finest watertight DAG cut fitting within maxTriangles', () => {
    const tables = buildThreeLevelTables();

    // Budget 12: accepts Group 0 (err=0.1 -> c4 + c2 + c3 = 12 tris).
    const cut12 = buildClusterLodRayTracingProxy(tables, 12);
    expect(cut12.usedCoarseCut).toBe(true);
    expect(cut12.triangleCount).toBe(12);
    expect(cut12.selectedErrorThreshold).toBeCloseTo(0.1, 5);

    // Budget 8: accepts Group 0 & Group 1 (err=0.2 -> c4 + c5 = 8 tris).
    const cut8 = buildClusterLodRayTracingProxy(tables, 8);
    expect(cut8.usedCoarseCut).toBe(true);
    expect(cut8.triangleCount).toBe(8);
    expect(cut8.selectedErrorThreshold).toBeCloseTo(0.2, 5);

    // Budget 4: accepts root Group 2 (err=0.5 -> c6 = 4 tris).
    const cut4 = buildClusterLodRayTracingProxy(tables, 4);
    expect(cut4.usedCoarseCut).toBe(true);
    expect(cut4.triangleCount).toBe(4);
    expect(cut4.selectedErrorThreshold).toBeCloseTo(0.5, 5);

    // Budget 2 (smaller than coarsest root cut): clamps cleanly to coarsest valid cut (4 tris).
    const cut2 = buildClusterLodRayTracingProxy(tables, 2);
    expect(cut2.usedCoarseCut).toBe(true);
    expect(cut2.triangleCount).toBe(4);
  });

  it('respects disabled groups and never breaks DAG watertightness', () => {
    const tables = buildThreeLevelTables(true);
    // Group 1 disabled -> Group 2 also blocked -> coarsest valid cut is c4 (4) + c2 (4) + c3 (4) = 12 tris.
    const proxy = buildClusterLodRayTracingProxy(tables, 4);
    expect(proxy.usedCoarseCut).toBe(true);
    expect(proxy.triangleCount).toBe(12);
  });

  it('preserves multi-material submesh slices and materialSlot indices on coarse cuts', () => {
    const fb = new Uint32Array(8 * 3);
    const tables = buildSyntheticDag(
      [[0, 1]],
      [{ error: 0.25, inputs: [0, 1] }],
      [
        {
          prod: 0,
          cons: 1,
          tris: makeTris(0, 4),
          matRanges: [{ materialIndex: 0, firstTriangle: 0, triangleCount: 4 }],
        },
        {
          prod: 0,
          cons: 1,
          tris: makeTris(10, 4),
          matRanges: [{ materialIndex: 1, firstTriangle: 0, triangleCount: 4 }],
        },
        {
          prod: 1,
          cons: 0,
          tris: [
            [1, 2, 3],
            [4, 5, 6],
            [7, 8, 9],
            [10, 11, 12],
          ],
          matRanges: [
            { materialIndex: 0, firstTriangle: 0, triangleCount: 1 },
            { materialIndex: 1, firstTriangle: 1, triangleCount: 3 },
          ],
        },
      ],
      fb,
      {
        materialSlots: [2, 5],
        fallbackSubmeshes: [
          { firstIndex: 0, indexCount: 12, materialSlot: 2 },
          { firstIndex: 12, indexCount: 12, materialSlot: 5 },
        ],
      },
    );

    const proxy = buildClusterLodRayTracingProxy(tables, 4);
    expect(proxy.usedCoarseCut).toBe(true);
    expect(proxy.triangleCount).toBe(4);
    expect(proxy.submeshes).toEqual([
      { firstIndex: 0, indexCount: 3, materialSlot: 2 },
      { firstIndex: 3, indexCount: 9, materialSlot: 5 },
    ]);
    expect(Array.from(proxy.indices.subarray(0, 3))).toEqual([1, 2, 3]);
    expect(Array.from(proxy.indices.subarray(3, 12))).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});
