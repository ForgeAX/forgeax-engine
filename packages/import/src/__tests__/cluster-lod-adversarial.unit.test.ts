import { packMeshTangentFrame32 } from '@forgeax/engine-geometry';
import { evaluateClusterLodCutCpu } from '@forgeax/engine-pack';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  areBoundaryMultisetsEqual,
  buildCanonicalSingleSubmeshAsset,
  buildClusterLod,
  createContactingThinSheetsMesh,
  createCurvedIrregularBridgeMesh,
  createFlatPlaneClusterMesh,
  createNonManifoldMeshCounterexample,
  createPerforatedPlateWithHolesMesh,
  createUltraThinSliverRibbonMesh,
  createUvSeamedTubeMesh,
  inspectDecodedCutTopology,
} from '../cluster-lod/index.js';

// Full offline bakes use the same wall-clock allowance as the multi-material fixtures.
describe('Stage 1 adversarial offline Cluster LOD geometry & refusal guards', () => {
  it('simplifies a coplanar flat plane with zero surface error and exact perimeter preservation', {
    timeout: 30_000,
  }, () => {
    const plane = createFlatPlaneClusterMesh(32, 32);
    const res = buildClusterLod(plane, { sourceKey: 'adversarial/flat-plane' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { asset, report } = res.value;
    expect(report.finestTriangleCount).toBe(2048);
    expect(report.coarsestTriangleCount).toBeLessThan(report.finestTriangleCount / 8);
    for (const grp of asset.groups) {
      expect(grp.error).toBeCloseTo(0, 5);
    }

    const finestTopo = inspectDecodedCutTopology(
      asset.fallbackIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    const coarsestCut = evaluateClusterLodCutCpu(asset, {
      view: { isOrthographic: true, near: 0.1, lodScale: 0 },
    });
    expect(coarsestCut.ok).toBe(true);
    if (!coarsestCut.ok) return;

    const coarseTopo = inspectDecodedCutTopology(
      coarsestCut.value.selectedIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    expect(coarseTopo.validManifold).toBe(true);
    expect(coarseTopo.nonDegenerate).toBe(true);
    expect(
      areBoundaryMultisetsEqual(finestTopo.boundaryMultiset, coarseTopo.boundaryMultiset),
    ).toBe(true);
  });

  it('preserves interior hole openings and outer silhouettes across every level on a perforated plate', () => {
    const perforated = createPerforatedPlateWithHolesMesh(36, 24);
    const res = buildClusterLod(perforated, {
      sourceKey: 'adversarial/perforated-holes',
      lockOpenBoundary: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { asset, report } = res.value;
    expect(report.openBoundaryEdgeCount).toBeGreaterThan(120);
    expect(report.extraProtectedTriangles).toBeGreaterThan(0);

    const finestTopo = inspectDecodedCutTopology(
      asset.fallbackIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    for (const lodScale of [0, 2, 12, 60]) {
      const cut = evaluateClusterLodCutCpu(asset, {
        view: { isOrthographic: true, near: 0.1, lodScale },
      });
      expect(cut.ok).toBe(true);
      if (!cut.ok) continue;
      const topo = inspectDecodedCutTopology(
        cut.value.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );
      expect(topo.validManifold).toBe(true);
      expect(topo.nonDegenerate).toBe(true);
      expect(areBoundaryMultisetsEqual(finestTopo.boundaryMultiset, topo.boundaryMultiset)).toBe(
        true,
      );
    }
  });

  it('preserves split UV seams without tearing longitudinal edges and supports 32-byte packed tangentFrame meshes', () => {
    const tube = createUvSeamedTubeMesh(28, 32);
    const res = buildClusterLod(tube, { sourceKey: 'adversarial/uv-seamed-tube' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { asset, report } = res.value;
    // Only the two circular end caps are open boundaries (2 * 28 = 56); the longitudinal UV seam is closed!
    expect(report.openBoundaryEdgeCount).toBe(56);
    expect(report.hardAttributeEdgeCount).toBe(32);

    const finestTopo = inspectDecodedCutTopology(
      asset.fallbackIndices,
      asset.vertexBytes,
      asset.header.vertexStrideBytes,
    );
    expect(finestTopo.boundaryMultiset.size).toBe(56);

    const coarsest = evaluateClusterLodCutCpu(asset, {
      view: { isOrthographic: true, near: 0.1, lodScale: 0 },
    });
    expect(coarsest.ok).toBe(true);
    if (coarsest.ok) {
      const coarseTopo = inspectDecodedCutTopology(
        coarsest.value.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );
      expect(coarseTopo.validManifold).toBe(true);
      expect(
        areBoundaryMultisetsEqual(finestTopo.boundaryMultiset, coarseTopo.boundaryMultiset),
      ).toBe(true);
    }

    // Verify 32-byte packed tangentFrame static mesh support:
    const packedBridgeRes = packMeshTangentFrame32(
      createCurvedIrregularBridgeMesh({ spanSegments: 48, crossSegments: 10 }),
    );
    expect(packedBridgeRes.ok).toBe(true);
    if (!packedBridgeRes.ok) return;
    const packedBuilt = buildClusterLod(packedBridgeRes.value, {
      sourceKey: 'adversarial/packed-32b-tangent-frame',
    });
    expect(packedBuilt.ok).toBe(true);
    if (packedBuilt.ok) {
      expect(packedBuilt.value.asset.header.vertexStrideBytes).toBe(24);
      expect(packedBuilt.value.report.synthesizedVertexCount).toBeGreaterThan(0);
    }
  });

  it('handles ultra-thin sliver triangles cleanly without NaN/Inf or degenerate collapse outputs', () => {
    const sliver = createUltraThinSliverRibbonMesh(64, 8);
    const res = buildClusterLod(sliver, { sourceKey: 'adversarial/ultra-thin-slivers' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { asset } = res.value;
    for (const grp of asset.groups) {
      expect(Number.isFinite(grp.error)).toBe(true);
      expect(grp.sphere.every(Number.isFinite)).toBe(true);
    }
    const cut = evaluateClusterLodCutCpu(asset, {
      view: { isOrthographic: true, near: 0.1, lodScale: 0 },
    });
    expect(cut.ok).toBe(true);
    if (cut.ok) {
      const topo = inspectDecodedCutTopology(
        cut.value.selectedIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );
      expect(topo.validManifold).toBe(true);
      expect(topo.nonDegenerate).toBe(true);
    }
  });

  it('cleanly refuses contacting thin sheets (both shared-vertex and disconnected epsilon-gap) without mis-welding', () => {
    const sharedSheets = createContactingThinSheetsMesh('shared-vertices');
    const sharedRes = buildClusterLod(sharedSheets, { sourceKey: 'adversarial/sheets-shared' });
    expect(sharedRes.ok).toBe(false);
    if (!sharedRes.ok) {
      expect(sharedRes.error.code).toBe('cluster-lod-contacting-thin-sheets');
      expect(sharedRes.error.keepOrdinaryMesh).toBe(true);
    }

    const gapSheets = createContactingThinSheetsMesh('disconnected-epsilon-gap');
    const gapRes = buildClusterLod(gapSheets, { sourceKey: 'adversarial/sheets-gap' });
    expect(gapRes.ok).toBe(false);
    if (!gapRes.ok) {
      expect(gapRes.error.code).toBe('cluster-lod-contacting-thin-sheets');
      expect(gapRes.error.keepOrdinaryMesh).toBe(true);
    }
  });

  it('cleanly refuses non-manifold edges, pinch vertices, degenerate faces, multi-material, and deformed meshes', () => {
    const tripleFin = buildClusterLod(createNonManifoldMeshCounterexample('triple-fin-edge'));
    expect(tripleFin.ok).toBe(false);
    if (!tripleFin.ok) {
      expect(tripleFin.error.code).toBe('cluster-lod-non-manifold-edge');
      expect(tripleFin.error.keepOrdinaryMesh).toBe(true);
    }

    const dupDir = buildClusterLod(createNonManifoldMeshCounterexample('duplicate-directed-edge'));
    expect(dupDir.ok).toBe(false);
    if (!dupDir.ok) {
      expect(dupDir.error.code).toBe('cluster-lod-non-manifold-edge');
      expect(dupDir.error.keepOrdinaryMesh).toBe(true);
    }

    const pinch = buildClusterLod(createNonManifoldMeshCounterexample('pinch-apex-vertex'));
    expect(pinch.ok).toBe(false);
    if (!pinch.ok) {
      expect(pinch.error.code).toBe('cluster-lod-non-manifold-vertex');
      expect(pinch.error.keepOrdinaryMesh).toBe(true);
    }

    // Degenerate collinear zero-area triangle:
    const degen = buildCanonicalSingleSubmeshAsset({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
      uvs: new Float32Array([0, 0, 0.5, 0, 1, 0]),
      tangents: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
    });
    const degenRes = buildClusterLod(degen);
    expect(degenRes.ok).toBe(false);
    if (!degenRes.ok) {
      expect(degenRes.error.code).toBe('cluster-lod-degenerate-source-triangle');
      expect(degenRes.error.keepOrdinaryMesh).toBe(true);
    }

    // Multi-material static mesh refusal:
    const basePlane = createFlatPlaneClusterMesh(4, 4);
    const multiMat: MeshAsset = {
      ...basePlane,
      materialSlots: [{ slotName: 'mat-a' }, { slotName: 'mat-b' }],
      submeshes: [
        {
          indexOffset: 0,
          indexCount: 48,
          vertexCount: 25,
          materialSlot: 0,
          topology: 'triangle-list',
        },
        {
          indexOffset: 48,
          indexCount: 48,
          vertexCount: 25,
          materialSlot: 1,
          topology: 'triangle-list',
        },
      ],
    };
    const multiMatAllowed = buildClusterLod(multiMat);
    expect(multiMatAllowed.ok).toBe(true);
    if (multiMatAllowed.ok) {
      expect(multiMatAllowed.value.asset.header.version).toBe(2);
      expect(multiMatAllowed.value.asset.materialSlots).toEqual([0, 1]);
    }
    const multiMatRes = buildClusterLod(multiMat, { allowMultiMaterial: false });
    expect(multiMatRes.ok).toBe(false);
    if (!multiMatRes.ok) {
      expect(multiMatRes.error.code).toBe('cluster-lod-multi-material-unsupported');
      expect(multiMatRes.error.keepOrdinaryMesh).toBe(true);
    }

    // Morph-target / deformed mesh refusal:
    const deformed: MeshAsset = {
      ...basePlane,
      morphTargets: [{ position: new Float32Array(25 * 3) }],
    };
    const deformedRes = buildClusterLod(deformed);
    expect(deformedRes.ok).toBe(false);
    if (!deformedRes.ok) {
      expect(deformedRes.error.code).toBe('cluster-lod-unsupported-deformation');
      expect(deformedRes.error.keepOrdinaryMesh).toBe(true);
    }
  });
});
