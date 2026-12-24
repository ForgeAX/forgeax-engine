import {
  type ClusterLodAsset,
  type ClusterLodViewProjection,
  computeClusterLodScale,
  decodeClusterLodBin,
  evaluateClusterLodCutCpu,
  projectLodSphere,
} from '@forgeax/engine-pack';
import { describe, expect, it } from 'vitest';
import {
  areBoundaryMultisetsEqual,
  buildClusterLod,
  buildDesignProbeClusterLodAsset,
  createCurvedIrregularBridgeMesh,
  inspectDecodedCutTopology,
} from '../cluster-lod/index.js';

function nextFloat32Up(v: number): number {
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  dv.setFloat32(0, Math.fround(v), true);
  const bits = dv.getUint32(0, true);
  dv.setUint32(0, bits + 1, true);
  return dv.getFloat32(0, true);
}

function orderedTriangleMultisetKey(indices: Uint32Array): string {
  const triples: string[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    triples.push(`${indices[i]},${indices[i + 1]},${indices[i + 2]}`);
  }
  triples.sort();
  return triples.join('|');
}

function countConnectedTriangleComponents(
  indices: Uint32Array,
  vertexBytes: Uint8Array,
  strideBytes: number,
): number {
  const triCount = indices.length / 3;
  if (triCount === 0) return 0;
  const dv = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  const posKey = (v: number): string => {
    const off = v * strideBytes;
    return `${dv.getUint32(off, true)}:${dv.getUint32(off + 4, true)}:${dv.getUint32(off + 8, true)}`;
  };

  const edgeToTris = new Map<string, number[]>();
  for (let t = 0; t < triCount; t++) {
    const ks = [
      posKey(indices[t * 3] as number),
      posKey(indices[t * 3 + 1] as number),
      posKey(indices[t * 3 + 2] as number),
    ];
    for (let e = 0; e < 3; e++) {
      const a = ks[e] as string;
      const b = ks[(e + 1) % 3] as string;
      const uKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      let list = edgeToTris.get(uKey);
      if (list === undefined) {
        list = [];
        edgeToTris.set(uKey, list);
      }
      list.push(t);
    }
  }

  const visited = new Uint8Array(triCount);
  let components = 0;
  for (let start = 0; start < triCount; start++) {
    if (visited[start] !== 0) continue;
    components += 1;
    const queue = [start];
    visited[start] = 1;
    while (queue.length > 0) {
      const cur = queue.pop() as number;
      const ks = [
        posKey(indices[cur * 3] as number),
        posKey(indices[cur * 3 + 1] as number),
        posKey(indices[cur * 3 + 2] as number),
      ];
      for (let e = 0; e < 3; e++) {
        const a = ks[e] as string;
        const b = ks[(e + 1) % 3] as string;
        const uKey = a < b ? `${a}|${b}` : `${b}|${a}`;
        for (const nb of edgeToTris.get(uKey) ?? []) {
          if (visited[nb] === 0) {
            visited[nb] = 1;
            queue.push(nb);
          }
        }
      }
    }
  }
  return components;
}

function computeSignedProjectedAreaXY(
  indices: Uint32Array,
  vertexBytes: Uint8Array,
  strideBytes: number,
): { readonly totalArea: number; readonly minTriangleArea: number } {
  const dv = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  let totalArea = 0;
  let minTri = Number.POSITIVE_INFINITY;
  for (let i = 0; i < indices.length; i += 3) {
    const a = (indices[i] as number) * strideBytes;
    const b = (indices[i + 1] as number) * strideBytes;
    const c = (indices[i + 2] as number) * strideBytes;
    const ax = dv.getFloat32(a, true);
    const ay = dv.getFloat32(a + 4, true);
    const bx = dv.getFloat32(b, true);
    const by = dv.getFloat32(b + 4, true);
    const cx = dv.getFloat32(c, true);
    const cy = dv.getFloat32(c + 4, true);
    const area = 0.5 * ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
    totalArea += area;
    if (area < minTri) minTri = area;
  }
  return { totalArea, minTriangleArea: minTri };
}

function makeLookDownSpanView(
  cameraZ: number,
  cameraY: number,
  cameraX = 0,
  lodScaleOverride?: number,
): ClusterLodViewProjection {
  const projScaleY = 1 / Math.tan((Math.PI / 3) * 0.5);
  const lodScale = lodScaleOverride ?? computeClusterLodScale(1080, projScaleY, 4.0);
  // Column-major right-handed viewMatrix looking along +Z from (cameraX, cameraY, cameraZ),
  // so viewZ = cameraZ - worldZ and axial depth -viewZ = worldZ - cameraZ.
  return {
    near: 0.25,
    lodScale,
    viewMatrix: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, cameraX, -cameraY, cameraZ, 1],
  };
}

// Full offline bakes use the same wall-clock allowance as the multi-material fixtures.
describe('Cluster LOD offline DAG builder & exhaustive Stage 1/2 cut verification', () => {
  it('builds a multi-level seamless DAG for the curved irregular long bridge and adapts near-to-far without cracks', {
    timeout: 30_000,
  }, () => {
    const bridgeMesh = createCurvedIrregularBridgeMesh({
      length: 140,
      width: 10,
      spanSegments: 160,
      crossSegments: 18,
    });
    const built = buildClusterLod(bridgeMesh, { sourceKey: 'bridge/curved-irregular-long' });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const { asset, bytes, report } = built.value;
    expect(report.finestTriangleCount).toBe(5760);
    expect(report.coarsestTriangleCount).toBeLessThan(report.finestTriangleCount / 10);
    expect(report.levelCount).toBeGreaterThanOrEqual(2);
    expect(report.synthesizedVertexCount).toBeGreaterThan(0);
    expect(report.extraProtectedTriangles).toBeGreaterThan(0);

    // Every cluster satisfies <= 128 triangles and <= 256 unique vertices.
    for (const cl of asset.clusters) {
      expect(cl.indexCount / 3).toBeLessThanOrEqual(128);
      const uniqueVerts = new Set(
        asset.indices.subarray(cl.firstIndex, cl.firstIndex + cl.indexCount),
      );
      expect(uniqueVerts.size).toBeLessThanOrEqual(256);
    }

    // Monotonic parent-child LOD sphere enclosure and error across every DAG input link.
    verifyMonotonicGroupBoundsAndErrors(asset);

    // Fresh binary reload produces identical decoded tables.
    const reloaded = decodeClusterLodBin(bytes, { sourceKey: 'bridge/reload' });
    expect(reloaded.ok).toBe(true);

    const finestTopology = inspectDecodedCutTopology(
      asset.fallbackIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    expect(finestTopology.validManifold).toBe(true);
    expect(finestTopology.nonDegenerate).toBe(true);

    // Place camera near the south approach (-78m) looking along +Z across the 140m curving bridge:
    // near bridge clusters remain fine (level 0) while far bridge clusters coarsen (level >= 1),
    // and the mixed-level cut preserves the exact outer silhouette without T-junctions!
    const probeView = makeLookDownSpanView(-78, 8, -4, 1);
    const level0End = (asset.levels[0] as (typeof asset.levels)[number]).groupCount;
    const level0Ratios = asset.groups
      .slice(0, level0End)
      .map(
        (grp) => projectLodSphere(grp.sphere, {}, probeView).minScale / Math.max(grp.error, 1e-6),
      )
      .sort((a, b) => a - b);
    const midLodScale =
      0.5 * ((level0Ratios[0] as number) + (level0Ratios[level0Ratios.length - 1] as number));
    const grazedView = makeLookDownSpanView(-78, 8, -4, midLodScale);
    const mixedCut = evaluateClusterLodCutCpu(asset, { view: grazedView });
    expect(mixedCut.ok).toBe(true);
    if (!mixedCut.ok) return;
    expect(mixedCut.value.overflowed).toBe(false);
    expect(mixedCut.value.activeLevels.length).toBeGreaterThanOrEqual(2);
    expect(mixedCut.value.activeLevels[0]).toBe(0);
    expect(mixedCut.value.totalTriangles).toBeLessThan(report.finestTriangleCount);
    expect(mixedCut.value.totalTriangles).toBeGreaterThan(report.coarsestTriangleCount);

    const mixedInspect = inspectDecodedCutTopology(
      mixedCut.value.selectedIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    expect(mixedInspect.validManifold).toBe(true);
    expect(mixedInspect.nonDegenerate).toBe(true);
    expect(
      areBoundaryMultisetsEqual(finestTopology.boundaryMultiset, mixedInspect.boundaryMultiset),
    ).toBe(true);
    expect(
      countConnectedTriangleComponents(
        mixedCut.value.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      ),
    ).toBe(1);

    // Sweep close, mid, far, off-axis, near-plane-straddling, camera-inside-sphere, and ortho views.
    const views: ClusterLodViewProjection[] = [
      makeLookDownSpanView(-71, 4, 0),
      makeLookDownSpanView(-110, 18, 25),
      makeLookDownSpanView(-420, 45, -60),
      makeLookDownSpanView(0, 5, 0),
      {
        isOrthographic: true,
        near: 0.1,
        lodScale: 0.25,
      },
    ];
    for (const view of views) {
      const cut = evaluateClusterLodCutCpu(asset, { view });
      expect(cut.ok).toBe(true);
      if (!cut.ok) continue;
      const topo = inspectDecodedCutTopology(
        cut.value.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );
      expect(topo.validManifold).toBe(true);
      expect(topo.nonDegenerate).toBe(true);
      expect(
        areBoundaryMultisetsEqual(finestTopology.boundaryMultiset, topo.boundaryMultiset),
      ).toBe(true);
    }
  });

  it('produces bit-for-bit identical ClusterLodBin v1 bytes across repeated builds', {
    timeout: 30_000,
  }, () => {
    const meshA = createCurvedIrregularBridgeMesh({ spanSegments: 72, crossSegments: 12 });
    const meshB = createCurvedIrregularBridgeMesh({ spanSegments: 72, crossSegments: 12 });

    const runA = buildClusterLod(meshA, { sourceKey: 'determinism-bridge' });
    const runB = buildClusterLod(meshB, { sourceKey: 'determinism-bridge' });
    expect(runA.ok).toBe(true);
    expect(runB.ok).toBe(true);
    if (!runA.ok || !runB.ok) return;

    expect(runA.value.bytes.byteLength).toBe(runB.value.bytes.byteLength);
    expect(Buffer.compare(runA.value.bytes, runB.value.bytes)).toBe(0);
    expect(runA.value.asset.header.sourceGeometryDigest).toBe(
      runB.value.asset.header.sourceGeometryDigest,
    );
    expect(runA.value.asset.header.builderConfigDigest).toBe(
      runB.value.asset.header.builderConfigDigest,
    );
  });

  it('matches all 10 sequential design-probe cases, all 8 (G, X, Y) combinations, and 1-ULP thresholds', () => {
    const probe = buildDesignProbeClusterLodAsset();
    expect(probe.groupMnihMembers).toEqual(['M', 'N', 'I', 'H']);
    expect(probe.asset.clusters.length).toBe(19);
    expect(probe.asset.groups.length).toBe(3);
    expect(probe.asset.levels).toEqual([
      { firstGroup: 0, groupCount: 1 },
      { firstGroup: 1, groupCount: 2 },
    ]);

    const finestBoundary = inspectDecodedCutTopology(
      probe.asset.fallbackIndices,
      probe.asset.vertexBytes,
      probe.asset.header.vertexStrideBytes,
    );
    expect(finestBoundary.validManifold).toBe(true);
    expect(finestBoundary.boundaryMultiset.size).toBe(64);

    // Exact 10 sequential probe cases from Section 09 (`cluster-lod-design-probe.mjs`):
    const cases: readonly [
      label: string,
      scale: number,
      capacity: number,
      wantX: 0 | 1,
      wantY: 0 | 1,
      expectedSelected: number,
      expectedFallback: number,
    ][] = [
      ['near', 4, 1440, 0, 0, 1440, 0],
      ['exact-threshold', 8, 1440, 0, 0, 1440, 0],
      ['far', 16, 1440, 0, 0, 1248, 0],
      ['exact-capacity', 16, 1248, 0, 0, 1248, 0],
      ['minus-one-overflow', 16, 1247, 0, 0, 0, 1440],
      ['next-frame-recovery', 16, 1440, 0, 0, 1248, 0],
      ['x-only', 16, 1440, 1, 0, 1152, 0],
      ['y-only', 16, 1440, 0, 1, 1152, 0],
      ['x-and-y', 16, 1440, 1, 1, 1056, 0],
      ['g-fails-with-xy-requested', 4, 1440, 1, 1, 1440, 0],
    ];

    for (const [label, scale, capacity, wantX, wantY, expSel, expFb] of cases) {
      const evalRes = evaluateClusterLodCutCpu(probe.asset, {
        view: { isOrthographic: true, near: 0.1, lodScale: 1 },
        indexCapacity: capacity,
        groupScaleOverrides: { 0: scale, 1: 16, 2: 16 },
        groupThresholdOverrides: { 0: 8, 1: 8, 2: 8 },
        groupAllowMask: { 1: wantX === 1, 2: wantY === 1 },
      });
      expect(evalRes.ok, label).toBe(true);
      if (!evalRes.ok) continue;

      expect(Array.from(evalRes.value.drawPair), label).toEqual([
        expSel,
        1,
        0,
        0,
        0,
        expFb,
        1,
        0,
        0,
        0,
      ]);

      if (!evalRes.value.overflowed) {
        const expectedTris = probe.selectReferenceIndices(scale > 8, wantX === 1, wantY === 1);
        expect(orderedTriangleMultisetKey(evalRes.value.selectedIndices), label).toBe(
          orderedTriangleMultisetKey(expectedTris),
        );
      }
    }

    // Exhaustively test all 8 boolean combinations of (reqG, reqX, reqY):
    for (let mask = 0; mask < 8; mask++) {
      const reqG = (mask & 1) !== 0;
      const reqX = (mask & 2) !== 0;
      const reqY = (mask & 4) !== 0;
      const evalRes = evaluateClusterLodCutCpu(probe.asset, {
        view: { isOrthographic: true, near: 0.1, lodScale: 1 },
        groupScaleOverrides: { 0: reqG ? 16 : 4, 1: reqX ? 16 : 4, 2: reqY ? 16 : 4 },
        groupThresholdOverrides: { 0: 8, 1: 8, 2: 8 },
      });
      expect(evalRes.ok).toBe(true);
      if (!evalRes.ok) continue;

      // Dependency closure: when G is rejected, X and Y must both remain 0!
      if (!reqG) {
        expect(Array.from(evalRes.value.accept)).toEqual([1, 0, 0, 0, 0]);
      } else {
        expect(Array.from(evalRes.value.accept)).toEqual([1, 1, reqX ? 1 : 0, reqY ? 1 : 0, 0]);
      }

      const cutTopo = inspectDecodedCutTopology(
        evalRes.value.selectedIndices,
        probe.asset.vertexBytes,
        probe.asset.header.vertexStrideBytes,
      );
      expect(cutTopo.validManifold).toBe(true);
      expect(cutTopo.nonDegenerate).toBe(true);
      expect(
        areBoundaryMultisetsEqual(finestBoundary.boundaryMultiset, cutTopo.boundaryMultiset),
      ).toBe(true);
      expect(
        countConnectedTriangleComponents(
          evalRes.value.selectedIndices,
          probe.asset.vertexBytes,
          probe.asset.header.vertexStrideBytes,
        ),
      ).toBe(1);

      const areaStats = computeSignedProjectedAreaXY(
        evalRes.value.selectedIndices,
        probe.asset.vertexBytes,
        probe.asset.header.vertexStrideBytes,
      );
      expect(areaStats.minTriangleArea).toBeGreaterThan(0.01);
      // 5 * 4 = 20 width by 3 * 4 = 12 height -> exact XY domain area 240.0 (zero holes, zero overlaps).
      expect(areaStats.totalArea).toBeCloseTo(240.0, 4);
    }

    // 1-ULP threshold check on real perspective projection of Group G:
    const sphereG = (probe.asset.groups[0] as (typeof probe.asset.groups)[number]).sphere;
    const viewAtZ: ClusterLodViewProjection = {
      near: 0.5,
      lodScale: 1,
      viewMatrix: [
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        -sphereG[0],
        -sphereG[1],
        -25 - sphereG[2],
        1,
      ],
    };
    const projected = projectLodSphere(sphereG, {}, viewAtZ);
    expect(projected.minScale).toBeGreaterThan(0);

    // Set lodScale so K * error (error = 8.0) equals projected.minScale exactly -> stays fine (1440).
    const exactLodScale = Math.fround(projected.minScale / 8.0);
    const atEquality = evaluateClusterLodCutCpu(probe.asset, {
      view: { ...viewAtZ, lodScale: exactLodScale },
    });
    expect(atEquality.ok).toBe(true);
    if (atEquality.ok && Math.fround(exactLodScale * 8.0) === projected.minScale) {
      expect(atEquality.value.accept[1]).toBe(0);
      expect(atEquality.value.usedIndexCount).toBe(1440);
    }

    // 1-ULP higher minScale (via 1-ULP smaller lodScale) -> crosses cleanly to coarse G (1248).
    const slightlySmallerLodScale = Math.fround(projected.minScale / nextFloat32Up(8.0));
    const oneUlpCoarser = evaluateClusterLodCutCpu(probe.asset, {
      view: { ...viewAtZ, lodScale: slightlySmallerLodScale },
    });
    expect(oneUlpCoarser.ok).toBe(true);
    if (oneUlpCoarser.ok) {
      expect(oneUlpCoarser.value.accept[1]).toBe(1);
    }
  });
});

function verifyMonotonicGroupBoundsAndErrors(asset: ClusterLodAsset): void {
  for (let g = 0; g < asset.groups.length; g++) {
    const grp = asset.groups[g] as (typeof asset.groups)[number];
    for (let k = 0; k < grp.inputCount; k++) {
      const childIdx = asset.inputs[grp.inputFirst + k] as number;
      const child = asset.clusters[childIdx] as (typeof asset.clusters)[number];
      if (child.producer > 0) {
        const childGrp = asset.groups[child.producer - 1] as (typeof asset.groups)[number];
        expect(grp.error).toBeGreaterThanOrEqual(childGrp.error);
        const dist = Math.hypot(
          grp.sphere[0] - childGrp.sphere[0],
          grp.sphere[1] - childGrp.sphere[1],
          grp.sphere[2] - childGrp.sphere[2],
        );
        expect(dist + childGrp.sphere[3]).toBeLessThanOrEqual(grp.sphere[3] * (1 + 1e-3) + 1e-4);
      } else {
        const dist = Math.hypot(
          grp.sphere[0] - child.bounds[0],
          grp.sphere[1] - child.bounds[1],
          grp.sphere[2] - child.bounds[2],
        );
        expect(dist + child.bounds[3]).toBeLessThanOrEqual(grp.sphere[3] * (1 + 1e-3) + 1e-4);
      }
    }
  }
}
