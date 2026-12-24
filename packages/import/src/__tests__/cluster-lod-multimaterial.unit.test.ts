import {
  buildClusterLodStreamingPackage,
  CLUSTER_LOD_BIN_VERSION,
  CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL,
  decodeClusterLodBin,
  decodeClusterLodRootPack,
  encodeClusterLodBin,
  evaluateClusterLodCutCpu,
  resolveClusterTriangleMaterialIndex,
} from '@forgeax/engine-pack';
import { describe, expect, it } from 'vitest';
import {
  buildClusterLod,
  compareMultiMaterialSplitVsUnifiedBaseline,
  createFlatPlaneClusterMesh,
  createTwoToneGabledHouseMesh,
} from '../cluster-lod/index.js';

// Each case runs the offline DAG builder for multiple inputs, including the
// independently simplified split control. Preserve the full fixture under load.
const bakeTimeoutMs = 30_000;

describe('Multi-material Cluster LOD construction and binary contract', () => {
  it('builds Two-Tone Gabled House with zero cross-material seam cracks while falsifiable unlocked split-by-material cracks', {
    timeout: bakeTimeoutMs,
  }, () => {
    const house = createTwoToneGabledHouseMesh({ gridSegments: 32 });
    expect(house.submeshes.length).toBe(2);
    expect(house.materialSlots.length).toBe(2);

    const built = buildClusterLod(house, {
      sourceKey: 's04/two-tone-gabled-house',
      maxClusterTriangles: 64,
      minClusterTriangles: 48,
      minGroupClusters: 4,
      maxGroupClusters: 8,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const { asset, report } = built.value;
    expect(asset.header.version).toBe(CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL);
    expect(report.materialSlotCount).toBe(2);
    expect(report.crossMaterialEdgeCount ?? 0).toBeGreaterThan(0);
    expect(report.levelCount).toBeGreaterThanOrEqual(2);
    expect(asset.materialSlots).toEqual([0, 1]);
    expect(asset.fallbackSubmeshes.length).toBe(2);
    expect(
      (asset.fallbackSubmeshes[0]?.indexCount ?? 0) + (asset.fallbackSubmeshes[1]?.indexCount ?? 0),
    ).toBe(asset.header.fallbackIndexCount);

    // Every cluster at every LOD level must have exhaustive, non-overlapping materialRanges
    for (let c = 0; c < asset.clusters.length; c++) {
      const cl = asset.clusters[c];
      const ranges = asset.clusterMaterialRanges[c];
      if (cl === undefined || ranges === undefined) throw new Error('missing cluster range');
      expect(ranges.length).toBeGreaterThanOrEqual(1);
      let cursor = 0;
      for (const rng of ranges) {
        expect(rng.firstTriangle).toBe(cursor);
        expect(rng.triangleCount).toBeGreaterThan(0);
        expect(rng.materialIndex === 0 || rng.materialIndex === 1).toBe(true);
        cursor += rng.triangleCount;
      }
      expect(cursor).toBe(cl.indexCount / 3);
      for (let t = 0; t < cursor; t++) {
        const m = resolveClusterTriangleMaterialIndex(ranges, t);
        expect(m === 0 || m === 1).toBe(true);
      }
    }

    // Falsifiable baseline: split-by-material without cross-part lock opens seam cracks > 0,
    // whereas unified multi-material Cluster LOD maintains 0 seam cracks across cuts!
    const baseline = compareMultiMaterialSplitVsUnifiedBaseline(house, asset);
    expect(baseline.splitIndependentSimplificationSeamCracks).toBeGreaterThan(0);
    expect(baseline.unifiedClusterLodCoarsestSeamCracks).toBe(0);
    expect(baseline.unifiedClusterLodMidCutSeamCracks).toBe(0);

    // Per-material CPU cut partition covers all selected triangles without overlap or loss
    for (const lodScale of [0, 12, 80, 1e6]) {
      const cut = evaluateClusterLodCutCpu(asset, { view: { lodScale } }).unwrap();
      const mat0Len = cut.selectedIndicesByMaterial[0]?.length ?? 0;
      const mat1Len = cut.selectedIndicesByMaterial[1]?.length ?? 0;
      expect(mat0Len + mat1Len).toBe(cut.selectedIndices.length);
      expect(mat0Len).toBeGreaterThan(0);
      expect(mat1Len).toBeGreaterThan(0);
    }

    // FXCR v2 streaming root pack preserves synonymous materialSlots & per-cluster materialRanges
    const streamPkg = buildClusterLodStreamingPackage(asset, {
      generation: 3,
      targetDetailPages: 3,
      partitionOrder: 'spatial-x',
    });
    const decodedRoot = decodeClusterLodRootPack(streamPkg.rootPackBytes);
    expect(decodedRoot.ok).toBe(true);
    if (decodedRoot.ok) {
      expect(decodedRoot.value.version).toBe(2);
      expect(decodedRoot.value.materialSlots).toEqual([0, 1]);
      expect(decodedRoot.value.rootFallbackSubmeshes?.length).toBe(2);
      expect(decodedRoot.value.clusterMaterialRanges?.length).toBe(asset.clusters.length);
    }
  });

  it('preserves v1 binary backward compatibility for single-slot meshes and rejects unknown versions or invalid material ranges', {
    timeout: bakeTimeoutMs,
  }, () => {
    const singleMesh = createFlatPlaneClusterMesh(16, 16);
    const singleBuilt = buildClusterLod(singleMesh, { sourceKey: 's04/v1-compat' }).unwrap();
    expect(singleBuilt.asset.header.version).toBe(CLUSTER_LOD_BIN_VERSION);
    expect(singleBuilt.asset.materialSlots).toEqual([0]);
    expect(singleBuilt.asset.fallbackSubmeshes).toEqual([
      { firstIndex: 0, indexCount: singleBuilt.asset.header.fallbackIndexCount, materialSlot: 0 },
    ]);

    // Unknown binary version -> cluster-lod-version-unsupported
    const corruptedVer = singleBuilt.bytes.slice();
    new DataView(corruptedVer.buffer).setUint32(4, 99, true);
    const verRes = decodeClusterLodBin(corruptedVer);
    expect(verRes.ok).toBe(false);
    if (!verRes.ok) {
      expect(verRes.error.code).toBe('cluster-lod-version-unsupported');
    }

    // Invalid overlapping / incomplete materialRanges -> cluster-lod-invalid-material-range
    const house = createTwoToneGabledHouseMesh({ gridSegments: 16 });
    const houseBuilt = buildClusterLod(house).unwrap();
    const badRanges = houseBuilt.asset.clusterMaterialRanges.map((cr, idx) =>
      idx === 0 ? [{ materialIndex: 0, firstTriangle: 0, triangleCount: 1 }] : cr,
    );
    const badEnc = encodeClusterLodBin({
      vertexStrideBytes: houseBuilt.asset.header.vertexStrideBytes,
      vertexCount: houseBuilt.asset.header.vertexCount,
      sourceGeometryDigest: houseBuilt.asset.header.sourceGeometryDigest,
      builderConfigDigest: houseBuilt.asset.header.builderConfigDigest,
      boundsSphere: houseBuilt.asset.header.boundsSphere,
      boundsMin: houseBuilt.asset.header.boundsMin,
      boundsMax: houseBuilt.asset.header.boundsMax,
      groups: houseBuilt.asset.groups,
      levels: houseBuilt.asset.levels,
      clusters: houseBuilt.asset.clusters,
      inputs: houseBuilt.asset.inputs,
      vertexBytes: houseBuilt.asset.vertexBytes,
      indices: houseBuilt.asset.indices,
      fallbackIndices: houseBuilt.asset.fallbackIndices,
      materialSlots: houseBuilt.asset.materialSlots,
      fallbackSubmeshes: houseBuilt.asset.fallbackSubmeshes,
      clusterMaterialRanges: badRanges,
    });
    expect(badEnc.ok).toBe(false);
    if (!badEnc.ok) {
      expect(badEnc.error.code).toBe('cluster-lod-invalid-material-range');
    }
  });
});
