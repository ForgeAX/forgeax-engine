import { createSphereGeometry, meshFromInterleaved } from '@forgeax/engine-geometry';
import {
  CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES,
  evaluateClusterLodCutCpu,
  readClusterLodRasterBounds,
} from '@forgeax/engine-pack';
import { describe, expect, it } from 'vitest';
import {
  buildClosedScanClusterLod,
  buildClusterLod,
  buildScanClusterLod,
  createContactingThinSheetsMesh,
  createNonManifoldMeshCounterexample,
  createUvSeamedTubeMesh,
  groupActiveClusters,
  inspectDecodedCutTopology,
  verifyDecodedGroupReplacement,
} from '../cluster-lod/index.js';
import {
  pinScanConflict,
  repeatedScanEdge,
  scanEdgeHistory,
} from '../cluster-lod/scan-edge-history.js';
import { preservesScanFans } from '../cluster-lod/scan-fans.js';
import { linkScanIslands } from '../cluster-lod/scan-locality.js';
import { simplifyScanWedges } from '../cluster-lod/scan-wedge.js';

function triangles(indices: ArrayLike<number>) {
  const keys: string[] = [];
  for (let i = 0; i < indices.length; i += 3)
    keys.push([indices[i], indices[i + 1], indices[i + 2]].join(','));
  return keys.sort();
}

function wedgeBoundary(indices: ArrayLike<number>) {
  const edges = new Set<string>();
  for (let i = 0; i < indices.length; i++) {
    const a = indices[i],
      b = indices[i % 3 === 2 ? i - 2 : i + 1];
    if (!edges.delete(`${b}:${a}`)) edges.add(`${a}:${b}`);
  }
  return edges;
}

describe('closed scan cluster import', () => {
  it('does not turn a zero-area UV face into a mirrored chart', () => {
    const uv = [
      [0, 0],
      [1, 0],
      [0, 0],
      [-2, 1],
      [-2, -1],
    ];
    const attributes = Float32Array.from(
      uv.flatMap(([u, v]) => [0, 0, 1, u as number, v as number]),
    );
    const [out] = simplifyScanWedges(
      Uint32Array.of(0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1),
      Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0),
      attributes,
      1,
      new Uint8Array(5),
      2,
      [0, 1, 2, 3, 4],
    );
    const coord = (i: number, j: number) => attributes[5 * (out[i] as number) + 3 + j] as number;
    for (let i = 0; i < out.length; i += 3) {
      const u = coord(i, 0),
        v = coord(i, 1);
      const area =
        (coord(i + 1, 0) - u) * (coord(i + 2, 1) - v) -
        (coord(i + 2, 0) - u) * (coord(i + 1, 1) - v);
      expect(area).toBeGreaterThanOrEqual(0);
    }
  });

  it('preserves a tetrahedron instead of making two faces coincide', () => {
    const triangles = Uint32Array.of(0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3);
    const [out, error] = simplifyScanWedges(
      triangles,
      Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1),
      new Float32Array(20),
      1,
      new Uint8Array(4),
      2,
      [0, 1, 2, 3],
    );
    expect(out).toEqual(triangles);
    expect(error).toBe(0);
  });

  it('opts into Pack raster bounds without changing scan topology or default bytes', async () => {
    const mesh = createUvSeamedTubeMesh(32, 32);
    const build = (rasterBounds: boolean) =>
      buildScanClusterLod(mesh, 'scan', 'lock-open', { rasterBounds });
    const original = (await buildScanClusterLod(mesh, 'scan')).unwrap();
    const off = (await build(false)).unwrap();
    const { asset } = (await build(true)).unwrap();
    const base = original.asset;
    expect(off.bytes.every((v, i) => v === original.bytes[i])).toBe(true);
    expect(off.bytes.length).toBe(original.bytes.length);
    expect(base.rasterBoundsBytes).toBeUndefined();
    expect(asset.header.flags).toBe(base.header.flags | CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS);
    expect(asset.header.builderConfigDigest).not.toBe(base.header.builderConfigDigest);
    expect(asset.header.sourceGeometryDigest).toBe(base.header.sourceGeometryDigest);
    expect(asset.rasterBoundsBytes?.length).toBe(
      asset.clusters.length * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES,
    );
    for (const k of [
      'levels',
      'groups',
      'clusters',
      'inputs',
      'vertexBytes',
      'indices',
      'fallbackIndices',
      'materialSlots',
      'clusterMaterialRanges',
      'fallbackSubmeshes',
    ] as const)
      expect(asset[k]).toEqual(base[k]);
    for (const [id, c] of asset.clusters.entries()) {
      const row = readClusterLodRasterBounds(asset, id);
      expect(row?.lodSphere).toEqual(c.producer ? asset.groups[c.producer - 1]?.sphere : c.bounds);
      expect(Math.sign(row?.edgeLength ?? 0)).toBe(c.producer ? 1 : -1);
    }
  });

  it('refreshes incoming collapses when the destination fan changes', () => {
    // The last two candidates share a changing destination neighbourhood.
    // Restarting after the first collapse rebuilds their costs from scratch.
    const heights = [1, 0, 2, 2, 3, 0, 2, 3, 2, 3, 2, 1, 1, 3, 1, 0, 1, 2, 3, 2, 1, 0, 0, 2, 1];
    const horizontal = [1, 1, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 0, 1, 0, 1, 0, 1];
    const faces: number[] = [];
    const xyz = new Float32Array(75);
    const attrs = new Float32Array(125);
    const classes = heights.map((h, i) => {
      const x = i % 5,
        y = Math.floor(i / 5);
      const nx = horizontal[i] as number;
      xyz.set([x, y, h / 4], i * 3);
      attrs.set([nx, 0, 1 - nx, x, y], i * 5);
      if (x && y) faces.push(i - 6, i - 5, i, i - 6, i, i - 1);
      return i;
    });
    const run = (input: Uint32Array, target: number) =>
      simplifyScanWedges(input, xyz, attrs, 1, new Uint8Array(25), target, classes);
    const input = Uint32Array.from(faces);
    const [intermediate, first] = run(input, 18);
    const [expected, last] = run(intermediate, 16);
    const [out, error] = run(input, 16);
    expect(out).toEqual(expected);
    expect(error).toBeCloseTo(Math.max(first, last), 6);
  });

  it('measures the retained row and scales the error with the mesh', () => {
    const indices = Uint32Array.of(0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1);
    const attrs = new Float32Array(25);
    for (let i = 0; i < 5; i++) attrs[5 * i + 2] = 1;
    // A flat fan has zero plane error. The horizontal diagonal preserves the center normal.
    for (const i of [2, 4]) {
      attrs[5 * i] = 1;
      attrs[5 * i + 2] = 0;
    }
    const positions = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0);
    const simplify = (scale: number) =>
      simplifyScanWedges(
        indices,
        positions.map((v) => v * scale),
        attrs,
        1,
        new Uint8Array(5),
        2,
        [0, 1, 2, 3, 4],
      );
    const [flat, flatError] = simplify(1);
    expect(flat).toEqual(Uint32Array.of(1, 2, 3, 1, 3, 4));
    expect(flatError).toBe(0);
    positions[2] = 0.5;
    const [unit, error] = simplify(1);
    const [large, largeError] = simplify(8);
    expect(error).toBeGreaterThan(0);
    expect(large).toEqual(unit);
    expect(largeError).toBeCloseTo(8 * error);
  });
  it('preserves the signed UV chart through endpoint collapses on a warped grid', async () => {
    const rows: number[] = [];
    const triangles: number[] = [];
    const n = 32;
    for (let i = 0; i < n * n; i++) {
      const x = i % n,
        y = Math.floor(i / n);
      rows.push(
        x,
        y,
        Math.sin(x * 0.3) * Math.sin(y * 0.3),
        0,
        0,
        1,
        x / n,
        (y + Math.sin(x * 0.7)) / n,
      );
      if (x && y) triangles.push(i - n - 1, i - n, i, i, i - 1, i - n - 1);
    }
    const mesh = meshFromInterleaved(Float32Array.from(rows), Uint32Array.from(triangles)).unwrap();
    const { asset, report } = (await buildScanClusterLod(mesh)).unwrap();
    expect(report.levelCount).toBeGreaterThan(1);
    expect(asset.fallbackIndices).toEqual(Uint32Array.from(triangles));
    const uv = (i: number) => rows[8 * (asset.indices[i] as number) + 6] as number;
    const v = (i: number) => rows[8 * (asset.indices[i] as number) + 7] as number;
    let invalid = 0;
    for (let i = 0; i < asset.indices.length; i += 3) {
      const area =
        (uv(i + 1) - uv(i)) * (v(i + 2) - v(i)) - (uv(i + 2) - uv(i)) * (v(i + 1) - v(i));
      if (!(area > 0)) invalid++;
    }
    expect(invalid).toBe(0);
  });
  it('retains fully open singleton faces only by request and requires one connected body', async () => {
    const rows: number[] = [];
    const body: number[] = [];
    for (let i = 0; i < 1024; i++) {
      const x = i % 32;
      const y = Math.floor(i / 32);
      rows.push(x, y, Math.sin(x) * Math.sin(y), 0, 0, 1, x / 32, y / 32);
      if (x && y) body.push(i - 33, i - 32, i, i, i - 1, i - 33);
    }
    for (const x of [40, 50]) {
      for (const [u, v] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ] as const)
        rows.push(x + u, v, 0, 0, 0, 1, u, v);
    }
    const first = [1024, 1025, 1026];
    const last = [1028, 1029, 1030];
    const make = (faces: number[]) =>
      meshFromInterleaved(Float32Array.from(rows), Uint32Array.from(faces)).unwrap();
    const mesh = make([...first, ...body, ...last]);
    expect((await buildScanClusterLod(mesh)).ok).toBe(false);
    const { asset, report } = (await buildScanClusterLod(mesh, 'scan', 'keep-isolated')).unwrap();
    expect(report.openBoundaryEdgeCount).toBe(130);
    expect(asset.fallbackIndices).toEqual(mesh.indices);
    const roots = asset.clusters.filter((c) => !c.producer && c.consumer > asset.groups.length);
    const kept = roots.flatMap((c) =>
      Array.from(asset.indices.subarray(c.firstIndex, c.firstIndex + c.indexCount)),
    );
    expect(triangles(kept)).toEqual(triangles([...first, ...last]));
    for (const faces of [
      [...first, ...last],
      [...body, ...first, 1024, 1026, 1027],
    ]) {
      const result = await buildScanClusterLod(make(faces), 'scan', 'keep-isolated');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.keepOrdinaryMesh).toBe(true);
    }
  });

  it('keeps the oriented leaves, split UV edges and fallback through near, far and return cuts', async () => {
    const source = createSphereGeometry(1, 32, 20).unwrap();
    const original = Uint32Array.from(source.indices ?? []);
    const built = (await buildClosedScanClusterLod(source)).unwrap();
    const { asset, report } = built;
    expect(report.levelCount).toBeGreaterThan(1);
    expect(report.hardAttributeEdgeCount).toBeGreaterThan(0);
    expect(asset.fallbackIndices).toEqual(original);
    expect(asset.vertexBytes).toEqual(
      new Uint8Array(
        source.vertices.buffer,
        source.vertices.byteOffset,
        source.vertices.byteLength,
      ),
    );
    const view = {
      near: 0.1,
      lodScale: 1000,
      viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -3, 1] as const,
    };
    const cut = (depth: number) =>
      evaluateClusterLodCutCpu(asset, {
        view: { ...view, viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -depth, 1] },
      }).unwrap();
    const near = cut(3),
      far = cut(10000),
      back = cut(3);
    expect(triangles(near.selectedIndices)).toEqual(triangles(original));
    expect(back.selectedIndices).toEqual(near.selectedIndices);
    expect(far.totalTriangles).toBe(report.coarsestTriangleCount);
    expect(far.totalTriangles).toBeLessThan(near.totalTriangles);
    expect(wedgeBoundary(far.selectedIndices)).toEqual(wedgeBoundary(original));
    const topology = inspectDecodedCutTopology(
      far.selectedIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    expect(topology.validManifold && topology.nonDegenerate).toBe(true);
    expect(topology.boundaryMultiset.size).toBe(0);
    const overflow = evaluateClusterLodCutCpu(asset, { view, indexCapacity: 3 }).unwrap();
    expect(overflow.overflowed).toBe(true);
    expect(overflow.drawPair[5]).toBe(original.length);
  });

  it('retains maximum-fill grouping for the general mesh path', () => {
    const clusters = Array.from({ length: 128 }, (_, clusterId) => ({
      clusterId,
      producer: 0,
      center: [clusterId, 0, 0] as const,
      indices: new Uint32Array([3 * clusterId, 3 * clusterId + 1, 3 * clusterId + 2]),
    }));
    const positions = Array.from({ length: 384 }, (_, i) => i);
    expect(groupActiveClusters(clusters, positions, 8, 32).map((g) => g.length)).toEqual([
      32, 32, 32, 32,
    ]);
  });

  it('keeps shared edges intact and adds unique weak links only across islands', () => {
    const edges = Array.from({ length: 129 }, () => new Map<number, number>());
    const order = edges.map((_, i) => i);
    const centers = new Float64Array(3 * edges.length);
    for (let i = 1; i < 128; i++) {
      edges[i - 1]?.set(i, 20);
      edges[i]?.set(i - 1, 20);
      centers[i * 3] = i;
    }
    centers[128 * 3] = 128;
    // The long run contributes no links. Only the singleton searches back.
    linkScanIslands(edges, () => ({ order, centers }), 1);
    expect(Array.from(edges[128]?.keys() ?? [])).toEqual([127, 126, 125, 124, 123]);
    expect(Array.from(edges[127] ?? [])).toEqual([
      [126, 20],
      [128, 1],
    ]);
    expect(edges.reduce((n, e) => n + e.size, 0)).toBe(2 * (127 + 5));
    linkScanIslands(
      edges,
      () => {
        throw new Error('connected graph needs no links');
      },
      1,
    );
  });

  it('uses the group midpoint on the first scan split before any stall', async () => {
    const { asset, report } = (await buildScanClusterLod(createUvSeamedTubeMesh(128, 64))).unwrap();
    expect(report.finestTriangleCount).toBe(16384);
    // 128 leaves, round(128 / 20) = 6. Filling to 32 would give four.
    expect(asset.levels[0]?.groupCount).toBe(6);
  });

  it.each([
    [28, 32],
    [2048, 4],
  ])('pins both rims and the UV split at every cut of a %i by %i tube', async (radial, axial) => {
    const mesh = createUvSeamedTubeMesh(radial, axial);
    const strict = await buildClosedScanClusterLod(mesh);
    expect(strict.ok).toBe(false);
    if (!strict.ok) expect(strict.error.code).toBe('cluster-lod-invalid-input');
    const { asset, report } = (await buildScanClusterLod(mesh)).unwrap();
    expect(report.openBoundaryEdgeCount).toBe(2 * radial);
    expect(report.hardAttributeEdgeCount).toBe(axial);
    expect(report.levelCount).toBeGreaterThan(1);
    expect(asset.fallbackIndices).toEqual(mesh.indices);
    const original = Uint32Array.from(mesh.indices ?? []);
    const expected = wedgeBoundary(original);
    expect(expected.size).toBe(2 * (radial + axial));
    const view = { near: 0.1, lodScale: 1 };
    let previous = Infinity;
    for (let level = 0; level <= asset.levels.length; level++) {
      const count = asset.levels.slice(0, level).reduce((sum, l) => sum + l.groupCount, 0);
      const cut = evaluateClusterLodCutCpu(asset, {
        view,
        groupAllowMask: asset.groups.map((_, i) => i < count),
        groupScaleOverrides: asset.groups.map(() => 1),
        groupThresholdOverrides: asset.groups.map(() => 0),
      }).unwrap();
      expect(cut.overflowed).toBe(false);
      expect(cut.totalTriangles).toBeLessThan(previous);
      previous = cut.totalTriangles;
      if (!level) expect(triangles(cut.selectedIndices)).toEqual(triangles(original));
      expect(wedgeBoundary(cut.selectedIndices)).toEqual(expected);
      const decoded = inspectDecodedCutTopology(
        cut.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );
      expect(decoded.validManifold && decoded.nonDegenerate).toBe(true);
      expect(decoded.boundaryMultiset.size).toBe(2 * radial);
    }
    expect(previous).toBe(report.coarsestTriangleCount);
  });

  it('retains ordinary geometry when the scan grouping cannot fit the parent budget', async () => {
    const mesh = createUvSeamedTubeMesh(2560, 2);
    const result = await buildScanClusterLod(mesh);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('cluster-lod-non-convergent-hierarchy');
      expect(result.error.keepOrdinaryMesh).toBe(true);
    }
  });

  it('rejects a shared diagonal even when both local replacements pass independently', () => {
    // Two opposite pyramids share a square rim with separate attribute rows.
    const points = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
    const positions = new Float32Array([...points, 0.5, 0.5, 1, ...points, 0.5, 0.5, -1]);
    const front = Uint32Array.of(0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4);
    const back = Uint32Array.of(6, 5, 9, 7, 6, 9, 8, 7, 9, 5, 8, 9);
    const a = Uint32Array.of(0, 1, 2, 0, 2, 3);
    const b = Uint32Array.of(7, 6, 5, 8, 7, 5);
    const alternative = Uint32Array.of(8, 6, 5, 8, 7, 6);
    for (const [child, parent] of [
      [front, a],
      [back, b],
      [back, alternative],
    ] as const) {
      expect(
        verifyDecodedGroupReplacement({
          childIndices: child,
          childClusterCount: 2,
          parentClusters: [parent],
          positions,
        }).ok,
      ).toBe(true);
    }
    const reserve = scanEdgeHistory(
      Uint32Array.of(...front, ...back),
      [0, 1, 2, 3, 4, 0, 1, 2, 3, 5],
      6,
    );
    expect(reserve(front, [a])).toBeUndefined();
    expect(reserve(back, [b])).toEqual([0, 2]);
    expect(reserve(back, [alternative])).toBeUndefined();
  });

  it('retries only while a conflicting position pair protects more original wedges', () => {
    const classes = [0, 1, 2, 3, 0, 2, 4, 5, 6, 7];
    const after = Uint32Array.of(0, 2, 3, 4, 5, 6);
    const before = Uint32Array.of(0, 1, 3, 1, 2, 3, 4, 6, 7, 7, 6, 5, 6, 8, 9);
    const pinned = new Uint8Array(classes.length);
    pinned[8] = 1;
    expect(repeatedScanEdge(before, classes, 8)).toBeUndefined();
    const conflict = repeatedScanEdge(after, classes, 8);
    expect(conflict).toEqual([0, 2]);
    if (!conflict) throw new Error('missing repeated edge');
    expect(pinScanConflict(before, classes, pinned, conflict)).toBe(true);
    expect([...pinned]).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 0]);
    expect(pinScanConflict(before, classes, pinned, conflict)).toBe(false);
  });

  it('preserves the pairing of open fan ends across group boundaries', () => {
    // A group can contain two disjoint sectors of the same vertex. The
    // neighbouring group joins them, so swapping ends would split the fan.
    const classes = [0, 1, 2, 3, 4, 5, 6, 0];
    const child = Uint32Array.of(0, 1, 5, 0, 5, 2, 7, 3, 6, 7, 6, 4);
    const valid = Uint32Array.of(0, 1, 2, 7, 3, 4, 1, 5, 2, 3, 6, 4);
    const swapped = Uint32Array.of(0, 1, 4, 7, 3, 2, 1, 5, 2, 3, 6, 4);
    expect(preservesScanFans(child, valid, classes, 7)).toBe(true);
    expect(preservesScanFans(child, swapped, classes, 7)).toBe(false);
  });

  it('rejects an extra closed fan even when the directed boundary is unchanged', () => {
    const classes = [0, 1, 2, 3, 4, 5, 6, 7];
    const open = Uint32Array.of(0, 1, 2);
    const sphere = Uint32Array.of(0, 3, 4, 0, 4, 5, 0, 5, 3, 3, 5, 4);
    const pinch = Uint32Array.of(...open, ...sphere);
    expect(wedgeBoundary(pinch)).toEqual(wedgeBoundary(open));
    expect(preservesScanFans(pinch, pinch, classes, 8)).toBe(false);
    const detached = Uint32Array.of(...open, ...sphere.map((v) => (v === 0 ? 6 : v)));
    expect(preservesScanFans(open, detached, classes, 8)).toBe(false);
  });

  it('refuses a protected 512-triangle batch that cannot fit two parent clusters', async () => {
    // The two pole fans and their UV splits leave 264 triangles after simplification.
    const shell = createSphereGeometry(1, 64, 5).unwrap();
    const result = await buildClosedScanClusterLod(shell);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('cluster-lod-non-convergent-hierarchy');
      expect(result.error.keepOrdinaryMesh).toBe(true);
    }
  });

  it('protects both sides of a finite fold and rejects a coplanar fold', async () => {
    function thin(height: number) {
      const rows = new Float32Array(32);
      rows[8] = 1;
      rows[17] = 1;
      rows[24] = 0.25;
      rows[25] = 0.25;
      rows[26] = height;
      rows[14] = 1;
      rows[23] = 1;
      rows[30] = 0.25;
      rows[31] = 0.25;
      for (let i = 0; i < 4; i++) rows[8 * i + 5] = 1;
      return meshFromInterleaved(
        rows,
        new Uint32Array([0, 1, 2, 1, 0, 3, 2, 1, 3, 0, 2, 3]),
      ).unwrap();
    }
    const shell = thin(0.001);
    expect(buildClusterLod(shell).ok).toBe(false);
    const result = await buildClosedScanClusterLod(shell);
    expect(result.unwrap().asset.fallbackIndices).toEqual(shell.indices);
    expect((await buildClosedScanClusterLod(thin(0))).ok).toBe(false);
  });

  it.each([
    false,
    true,
  ])('keeps an attached fin and host faces at every cut (split rows: %s)', async (split) => {
    const width = 64;
    const rows = new Float32Array((width * width + (split ? 2 : 1)) * 8);
    const body: number[] = [];
    for (let i = 0; i < width * width; i++) {
      const x = i % width;
      const y = Math.floor(i / width);
      rows.set([x, y, Math.sin(x) * Math.sin(y), 0, 0, 1, x / width, y / width], 8 * i);
      if (x && y) body.push(i - width - 1, i - width, i, i, i - 1, i - width - 1);
    }
    const a = 10 * width + 10,
      b = a + width + 1,
      tip = width * width;
    rows.set([10, 10, 1, 0, 1, 0, 0, 1], 8 * tip);
    if (split) rows.set([10, 10, 1, 0, -1, 0, 1, 0], 8 * (tip + 1));
    const fin = [a, b, tip, split ? tip + 1 : tip, b, a];
    const make = (faces: number[]) =>
      meshFromInterleaved(rows, Uint32Array.from([...faces, ...body])).unwrap();
    const source = make(fin);
    expect(buildClusterLod(source).ok).toBe(false);
    expect((await buildClosedScanClusterLod(source)).ok).toBe(false);
    const { asset, report } = (await buildScanClusterLod(source)).unwrap();
    expect(asset.fallbackIndices).toEqual(source.indices);
    expect(asset.vertexBytes).toEqual(
      new Uint8Array(
        source.vertices.buffer,
        source.vertices.byteOffset,
        source.vertices.byteLength,
      ),
    );
    expect(report.levelCount).toBeGreaterThan(0);
    const expected = triangles([...fin, a, a + 1, b, b, b - 1, a]);
    for (let level = 0; level <= asset.levels.length; level++) {
      const groups = asset.levels.slice(0, level).reduce((n, l) => n + l.groupCount, 0);
      const cut = evaluateClusterLodCutCpu(asset, {
        view: { near: 0.1, lodScale: 1 },
        groupAllowMask: asset.groups.map((_, i) => i < groups),
        groupScaleOverrides: asset.groups.map(() => 1),
        groupThresholdOverrides: asset.groups.map(() => 0),
      }).unwrap();
      expect(cut.overflowed).toBe(false);
      const faces = triangles(cut.selectedIndices);
      expect(faces.filter((f) => expected.includes(f))).toEqual(expected);
      if (!level) expect(faces).toEqual(triangles(source.indices ?? []));
    }
    for (const faces of [
      [a, b, tip],
      [a, b, tip, a, b, tip],
      [...fin, ...fin],
    ]) {
      const rejected = await buildScanClusterLod(make(faces));
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error.keepOrdinaryMesh).toBe(true);
    }
  });

  it('retains strict refusal for duplicate faces, disconnected sheets, bad edges and pinches', async () => {
    for (const [mesh, code] of [
      [createContactingThinSheetsMesh('shared-vertices'), 'cluster-lod-contacting-thin-sheets'],
      [createContactingThinSheetsMesh('disconnected-epsilon-gap'), 'cluster-lod-invalid-input'],
      [
        createNonManifoldMeshCounterexample('duplicate-directed-edge'),
        'cluster-lod-non-manifold-edge',
      ],
      [createNonManifoldMeshCounterexample('triple-fin-edge'), 'cluster-lod-non-manifold-edge'],
      [createNonManifoldMeshCounterexample('pinch-apex-vertex'), 'cluster-lod-non-manifold-vertex'],
    ] as const) {
      for (const build of [buildClosedScanClusterLod, buildScanClusterLod]) {
        const result = await build(mesh);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(code);
          expect(result.error.keepOrdinaryMesh).toBe(true);
        }
      }
    }
  });
});
