import { evaluateClusterLodCutCpu } from '@forgeax/engine-pack';
import { describe, expect, it } from 'vitest';
import {
  areBoundaryMultisetsEqual,
  buildClusterLod,
  createFlatPlaneClusterMesh,
  createTwoToneGabledHouseMesh,
  inspectDecodedCutTopology,
} from '../cluster-lod/index.js';

const locked = { lockOpenBoundary: true, maxClusterTriangles: 32 };
const partial = { ...locked, allowPartialReduction: true };

describe('Locked Cluster LOD reduction', () => {
  it('distinguishes a parent budget rejection from an irreducible silhouette', () => {
    const house = createTwoToneGabledHouseMesh({ gridSegments: 8 });
    const strip = createFlatPlaneClusterMesh(1, 40);
    const refusal = { code: 'cluster-lod-non-convergent-hierarchy', keepOrdinaryMesh: true };
    expect(buildClusterLod(house, locked)).toMatchObject({
      ok: false,
      error: { ...refusal, detail: { parentBudgetGroups: 1 } },
    });
    expect(buildClusterLod(strip, partial)).toMatchObject({
      ok: false,
      error: { ...refusal, detail: { noTriangleReductionGroups: 1 } },
    });
    expect(buildClusterLod(house, { ...partial, maxClusterTriangles: 64 })).toMatchObject({
      ok: false,
      error: { ...refusal, detail: { noClusterReductionGroups: 1 } },
    });
  });

  it('keeps nearly all-boundary geometry ordinary even when one fewer cluster fits', () => {
    // A one-cell strip with one wider end. Only one position is interior.
    const plane = createFlatPlaneClusterMesh(2, 191);
    if (!plane.indices) throw new Error('Expected indexed fixture');
    const indices = plane.indices.filter((_, i) => i < 24 || i % 12 < 6);
    const submeshes = plane.submeshes.map((s) => ({ ...s, indexCount: indices.length }));
    expect(
      buildClusterLod(
        { ...plane, indices, submeshes },
        {
          lockOpenBoundary: true,
          allowPartialReduction: true,
        },
      ),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'cluster-lod-non-convergent-hierarchy',
        keepOrdinaryMesh: true,
        detail: { sourceTriangles: 386, savedTriangles: 2, minimumSavedTriangles: 97 },
      },
    });
  });

  it('admits a single smaller, bounded replacement without moving wall or roof edges', () => {
    const house = createTwoToneGabledHouseMesh({ gridSegments: 8 });
    const result = buildClusterLod(house, partial);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { asset, report } = result.value;
    expect(report.levels).toMatchObject([
      {
        inputClusterCount: 4,
        outputClusterCount: 3,
        inputTriangleCount: 128,
        outputTriangleCount: 66,
      },
    ]);
    expect(report.synthesizedVertexCount).toBeLessThanOrEqual(report.baseVertexCount);
    expect(asset.indices.length).toBeLessThan(2 * asset.fallbackIndices.length);
    expect(asset.fallbackIndices).toEqual(house.indices);
    expect(asset.materialSlots).toEqual([0, 1]);
    for (const c of asset.clusters) {
      expect(c.indexCount).toBeLessThanOrEqual(3 * locked.maxClusterTriangles);
      expect(c.firstIndex + c.indexCount).toBeLessThanOrEqual(asset.indices.length);
    }
    const topology = (indices: Uint32Array) =>
      inspectDecodedCutTopology(indices, asset.vertexBytes, asset.header.vertexStrideBytes);
    for (const material of [0, 1]) {
      const section = asset.fallbackSubmeshes[material];
      if (!section) throw new Error('Missing source section');
      const original = topology(
        asset.fallbackIndices.slice(section.firstIndex, section.firstIndex + section.indexCount),
      );
      const indices: number[] = [];
      for (const [i, c] of asset.clusters.entries()) {
        if (c.producer === 0) continue;
        const ranges = asset.clusterMaterialRanges[i];
        if (!ranges) throw new Error('Missing material ranges');
        for (const range of ranges) {
          if (range.materialIndex !== material) continue;
          const start = c.firstIndex + 3 * range.firstTriangle;
          indices.push(...asset.indices.subarray(start, start + 3 * range.triangleCount));
        }
      }
      const coarse = topology(Uint32Array.from(indices));
      expect(coarse.validManifold && coarse.nonDegenerate).toBe(true);
      expect(areBoundaryMultisetsEqual(original.boundaryMultiset, coarse.boundaryMultiset)).toBe(
        true,
      );
    }
    for (const [lodScale, triangles] of [
      [0, 66],
      [100, 128],
    ] as const) {
      const cut = evaluateClusterLodCutCpu(asset, { view: { isOrthographic: true, lodScale } });
      expect(cut.ok && cut.value.selectedIndices.length / 3).toBe(triangles);
    }
  });

  it('preserves ordinary builds and rejects unlocked or degenerate inputs', () => {
    const house = createTwoToneGabledHouseMesh({ gridSegments: 8 });
    const cfg = { ...locked, maxClusterTriangles: 28 };
    const base = buildClusterLod(house, cfg);
    const off = buildClusterLod(house, { ...cfg, allowPartialReduction: false });
    const on = buildClusterLod(house, { ...cfg, allowPartialReduction: true });
    if (!base.ok || !off.ok || !on.ok) throw new Error('Expected a regular hierarchy');
    expect(off.value.bytes).toEqual(base.value.bytes);
    expect(on.value.report).toEqual(base.value.report);
    expect(on.value.asset.header.builderConfigDigest).not.toBe(
      base.value.asset.header.builderConfigDigest,
    );
    expect(buildClusterLod(house, { ...partial, lockOpenBoundary: false })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-invalid-input', keepOrdinaryMesh: true },
    });
    const bad = createFlatPlaneClusterMesh(4, 4);
    if (!bad.indices) throw new Error('Expected indexed fixture');
    bad.indices.fill(0, 0, 3);
    expect(buildClusterLod(bad, partial)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-degenerate-source-triangle', keepOrdinaryMesh: true },
    });
  });
});
