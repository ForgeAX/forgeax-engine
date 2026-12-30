import type {
  ClusterLodController,
  ClusterLodGpuReadbackSnapshot,
  ClusterLodPreparedInstanceDraw,
  ClusterLodPreparedViewPlan,
  DirectRowIndirectObjectInfo,
} from '@forgeax/engine-shader/kernel-frame';
import { CLUSTER_LOD_OPAQUE_QUEUE, OBJ_FLAG_VISIBLE } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  buildBenchmarkSchedule,
  computePercentiles,
  partitionDisjointBenchmarkGroups,
  validateWindowIntegrity,
} from '../../../../scripts/bench/lib/alpine-s01-harness.mjs';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../handles.js';
import {
  buildSceneGeometryInventory,
  decodeGeometryRoutingPixelReadback,
  extractRawUnpatchedRoutingHitCounts,
  type SceneGeometryInventory,
  type SceneGeometryObjectRecord,
  validateSceneGeometryInventory,
  verifyRawRoutingHitsAgainstReferenceMask,
} from '../pipeline/scene-geometry-inventory.js';
import type { CachedMeshRecord } from '../pipeline/standard-renderer-resources.js';

function makeValidBaselineInventory(): SceneGeometryInventory {
  const arch: SceneGeometryObjectRecord = {
    objectKey: 'entity:1',
    entityId: 1,
    name: 'arch:arch#0',
    category: 'arch',
    assetId: 'arch',
    resourceKey: 'asset-handle:1',
    gpuAllocationKey: 'gpu-mesh:1',
    sourceDownloadKey: 'arch.clod',
    assetRevision: 1,
    hasClusterPayload: true,
    downloadedSourceBytes: 5171792,
    decodedOrGeneratedBytes: 3800000,
    gpuAllocatedBytes: 4200000,
    transientInFlightPeakBytes: 'unknown',
    fileBytes: 5171792,
    residentBytes: 4200000,
    sourceTriangles: 48672,
    submeshCount: 1,
    requestedPath: 'cluster-lod-gbuffer',
    actualPath: 'cluster-lod-gbuffer',
    resolvedGeometryPath: 'cluster-lod-gbuffer',
    inMainFrustum: true,
    choiceBasis: 'cluster-lod-admitted',
    reason: '',
    cost: {
      counterSource: 'gpu-readback',
      drawRecordCount: 1,
      submittedTriangles: 12400,
      indexCopyBytes: 148800,
      visiblePixels: 180,
    },
    drawRecords: [
      {
        objectId: 101,
        sceneRow: 0,
        submeshIndex: 0,
        materialSlot: 0,
        materialSlotName: 'stone',
        materialId: 1,
        actualPath: 'cluster-lod-gbuffer',
        drawKind: 'cluster-selected-indirect',
        batchKey: 'main:m1:t1',
        batchSlot: 0,
        indirectByteOffset: 0,
        triangleCount: 12400,
        counterSource: 'gpu-readback',
        visiblePixels: 180,
      },
    ],
  };

  const house: SceneGeometryObjectRecord = {
    objectKey: 'entity:2',
    entityId: 2,
    name: 'multi:house0#0',
    category: 'multi',
    assetId: 'house0',
    resourceKey: 'asset-handle:2',
    gpuAllocationKey: 'gpu-mesh:2',
    sourceDownloadKey: 'house0.bin',
    assetRevision: 1,
    hasClusterPayload: false,
    downloadedSourceBytes: 56040,
    decodedOrGeneratedBytes: 56040,
    gpuAllocatedBytes: 56040,
    transientInFlightPeakBytes: 'unknown',
    fileBytes: 56040,
    residentBytes: 56040,
    sourceTriangles: 640,
    submeshCount: 2,
    requestedPath: 'cluster-lod-gbuffer',
    actualPath: 'ordinary-gbuffer',
    resolvedGeometryPath: 'ordinary-gbuffer',
    inMainFrustum: true,
    choiceBasis: 'cluster-lod-admission-rejected',
    reason: 'non-opaque-or-multi-material:submeshes=2',
    cost: {
      counterSource: 'actual-draw-command',
      drawRecordCount: 2,
      submittedTriangles: 640,
      indexCopyBytes: 0,
      visiblePixels: 140,
    },
    drawRecords: [
      {
        objectId: 102,
        sceneRow: 1,
        submeshIndex: 0,
        materialSlot: 0,
        materialSlotName: 'stone',
        materialId: 1,
        actualPath: 'ordinary-gbuffer',
        drawKind: 'ordinary-direct',
        triangleCount: 240,
        counterSource: 'actual-draw-command',
        visiblePixels: 60,
      },
      {
        objectId: 103,
        sceneRow: 2,
        submeshIndex: 1,
        materialSlot: 1,
        materialSlotName: 'paint',
        materialId: 2,
        actualPath: 'ordinary-gbuffer',
        drawKind: 'ordinary-direct',
        triangleCount: 400,
        counterSource: 'actual-draw-command',
        visiblePixels: 80,
      },
    ],
  };

  const train: SceneGeometryObjectRecord = {
    objectKey: 'entity:3',
    entityId: 3,
    name: 'rail:locomotive#0',
    category: 'rail',
    assetId: 'locomotive',
    resourceKey: 'asset-handle:3',
    gpuAllocationKey: 'gpu-mesh:3',
    sourceDownloadKey: 'locomotive.bin',
    assetRevision: 2,
    hasClusterPayload: false,
    downloadedSourceBytes: 355968,
    decodedOrGeneratedBytes: 355968,
    gpuAllocatedBytes: 355968,
    transientInFlightPeakBytes: 'unknown',
    fileBytes: 355968,
    residentBytes: 355968,
    sourceTriangles: 4200,
    submeshCount: 1,
    requestedPath: 'cluster-lod-gbuffer',
    actualPath: 'ordinary-gbuffer',
    resolvedGeometryPath: 'ordinary-gbuffer',
    inMainFrustum: true,
    choiceBasis: 'ordinary-asset-retained',
    reason: 'ordinary-rigid-vehicle-pending-cluster-bake',
    cost: {
      counterSource: 'actual-draw-command',
      drawRecordCount: 1,
      submittedTriangles: 4200,
      indexCopyBytes: 0,
      visiblePixels: 120,
    },
    drawRecords: [
      {
        objectId: 104,
        sceneRow: 3,
        submeshIndex: 0,
        materialSlot: 0,
        materialSlotName: 'paint',
        materialId: 2,
        actualPath: 'ordinary-gbuffer',
        drawKind: 'ordinary-direct',
        triangleCount: 4200,
        counterSource: 'actual-draw-command',
        visiblePixels: 120,
      },
    ],
  };

  return {
    receiptIdentity: {
      frameId: 3,
      deviceGeneration: 1,
      graphGeneration: 1,
      status: 'matched',
    },
    width: 32,
    height: 20,
    requestedRenderPath: 'deferred',
    requestedClusterLod: true,
    requestedVisibilityBuffer: false,
    activeVisibilityBuffer: false,
    uniqueAssets: {
      totalAssets: 3,
      clusterAssets: 1,
      ordinaryAssets: 2,
      totalDownloadedSourceBytes: 5583800,
      totalDecodedOrGeneratedBytes: 4212008,
      totalGpuAllocatedBytes: 4612008,
      dynamicClusterBatchGpuBytes: 0,
      totalTransientInFlightPeakBytes: 'unknown',
      totalFileBytes: 5583800,
      clusterFileBytes: 5171792,
      ordinaryFileBytes: 412008,
      totalResidentBytes: 4612008,
      clusterResidentBytes: 4200000,
      ordinaryResidentBytes: 412008,
      assets: [
        {
          resourceKey: 'asset-handle:1',
          gpuAllocationKey: 'gpu-mesh:1',
          sourceDownloadKey: 'arch.clod',
          assetId: 'arch',
          assetRevision: 1,
          category: 'arch',
          hasClusterPayload: true,
          instanceCount: 1,
          sourceTrianglesPerInstance: 48672,
          downloadedSourceBytes: 5171792,
          decodedOrGeneratedBytes: 3800000,
          gpuAllocatedBytes: 4200000,
          transientInFlightPeakBytes: 'unknown',
          fileBytes: 5171792,
          residentBytes: 4200000,
        },
        {
          resourceKey: 'asset-handle:2',
          gpuAllocationKey: 'gpu-mesh:2',
          sourceDownloadKey: 'house0.bin',
          assetId: 'house0',
          assetRevision: 1,
          category: 'multi',
          hasClusterPayload: false,
          instanceCount: 1,
          sourceTrianglesPerInstance: 640,
          downloadedSourceBytes: 56040,
          decodedOrGeneratedBytes: 56040,
          gpuAllocatedBytes: 56040,
          transientInFlightPeakBytes: 'unknown',
          fileBytes: 56040,
          residentBytes: 56040,
        },
        {
          resourceKey: 'asset-handle:3',
          gpuAllocationKey: 'gpu-mesh:3',
          sourceDownloadKey: 'locomotive.bin',
          assetId: 'locomotive',
          assetRevision: 2,
          category: 'rail',
          hasClusterPayload: false,
          instanceCount: 1,
          sourceTrianglesPerInstance: 4200,
          downloadedSourceBytes: 355968,
          decodedOrGeneratedBytes: 355968,
          gpuAllocatedBytes: 355968,
          transientInFlightPeakBytes: 'unknown',
          fileBytes: 355968,
          residentBytes: 355968,
        },
      ],
    },
    expandedSource: {
      totalObjects: 3,
      clusterObjects: 1,
      ordinaryObjects: 2,
      expandedSourceTriangles: 53512,
      clusterExpandedTriangles: 48672,
      ordinaryExpandedTriangles: 4840,
      clusterObjectRatio: 1 / 3,
      clusterTriangleRatio: 48672 / 53512,
    },
    submittedDraws: {
      counterSource: 'gpu-readback',
      activeObjects: 3,
      culledObjects: 0,
      drawRecordCount: 4,
      clusterDrawRecords: 1,
      ordinaryDrawRecords: 3,
      fallbackDrawRecords: 0,
      submittedTriangles: 17240,
      clusterSubmittedTriangles: 12400,
      ordinarySubmittedTriangles: 4840,
      fallbackSubmittedTriangles: 0,
      indexCopyBytes: 148800,
      byActualPath: {
        'cluster-lod-gbuffer': { objects: 1, draws: 1, triangles: 12400 },
        'ordinary-gbuffer': { objects: 2, draws: 3, triangles: 4840 },
      },
    },
    visiblePixels: {
      available: true,
      counterSource: 'gpu-readback',
      width: 32,
      height: 20,
      totalViewportPixels: 640,
      skyPixels: 200,
      skyRatio: 200 / 640,
      geometryPixels: 440,
      geometryRatio: 440 / 640,
      unattributedGeometryPixels: 0,
      culledObjectPixels: 0,
      mainPassDepthVerified: true,
      mainDepthUnmatchedPixels: 0,
      mainPassOmittedPixels: 0,
      frontSurfaceOverdrawPixels: 0,
      maxPixelHitCount: 1,
      conflictingAttributionPixels: 0,
      byActualPath: {
        'cluster-lod-gbuffer': 180,
        'ordinary-gbuffer': 260,
      },
    },
    byCategory: {
      arch: {
        uniqueAssets: 1,
        downloadedSourceBytes: 5171792,
        decodedOrGeneratedBytes: 3800000,
        gpuAllocatedBytes: 4200000,
        transientInFlightPeakBytes: 'unknown',
        fileBytes: 5171792,
        residentBytes: 4200000,
        objects: 1,
        expandedSourceTriangles: 48672,
        activeObjects: 1,
        culledObjects: 0,
        drawRecords: 1,
        submittedTriangles: 12400,
        visiblePixels: 180,
      },
      multi: {
        uniqueAssets: 1,
        downloadedSourceBytes: 56040,
        decodedOrGeneratedBytes: 56040,
        gpuAllocatedBytes: 56040,
        transientInFlightPeakBytes: 'unknown',
        fileBytes: 56040,
        residentBytes: 56040,
        objects: 1,
        expandedSourceTriangles: 640,
        activeObjects: 1,
        culledObjects: 0,
        drawRecords: 2,
        submittedTriangles: 640,
        visiblePixels: 140,
      },
      rail: {
        uniqueAssets: 1,
        downloadedSourceBytes: 355968,
        decodedOrGeneratedBytes: 355968,
        gpuAllocatedBytes: 355968,
        transientInFlightPeakBytes: 'unknown',
        fileBytes: 355968,
        residentBytes: 355968,
        objects: 1,
        expandedSourceTriangles: 4200,
        activeObjects: 1,
        culledObjects: 0,
        drawRecords: 1,
        submittedTriangles: 4200,
        visiblePixels: 120,
      },
    },
    objects: [arch, house, train],
  };
}

function makeIdentityViewProj(): Float32Array {
  return Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
}

function makeTestMesh(meshId: number, tris: number): CachedMeshRecord {
  return {
    meshId: meshId as MeshId,
    skinned: false,
    indexCount: tris * 3,
    vertexCount: tris * 3,
    isUint32Index: true,
    vertexStrideBytes: 48,
    revision: 1,
    submeshes: [
      {
        firstIndex: 0,
        indexCount: tris * 3,
        baseVertex: 0,
        firstVertex: 0,
        vertexCount: tris * 3,
      },
    ],
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
  };
}

function makeTestObj(
  meshId: number,
  queue = CLUSTER_LOD_OPAQUE_QUEUE,
): DirectRowIndirectObjectInfo {
  return {
    meshId: meshId as MeshId,
    materialId: 1 as MaterialId,
    submeshStart: 0,
    queue,
    layerMask: 1,
    objFlags: OBJ_FLAG_VISIBLE,
    world: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
    offset: 0,
    localBoundsMin: [-0.5, -0.5, -0.5],
    localBoundsMax: [0.5, 0.5, 0.5],
    skinned: false,
  };
}

describe('SceneGeometryInventory contract & R1-R4 falsifiable negative controls', () => {
  it('passes validation when every drawable object has complete provenance, 4-tier triangle consistency, and closed pixel partition', () => {
    const inv = makeValidBaselineInventory();
    const res = validateSceneGeometryInventory(inv, {
      expectedObjectKeys: ['entity:1', 'entity:2', 'entity:3'],
      expectedMaterialSlotsByObjectKey: new Map([
        ['entity:1', [0]],
        ['entity:2', [0, 1]],
        ['entity:3', [0]],
      ]),
      expectedVisibleOrdinaryObjectKeys: ['entity:2', 'entity:3'],
      requireVisiblePixels: true,
      requireMatchedReceipt: true,
      maxFrontSurfaceOverdrawPixels: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
  });

  it('Falsifier 1: fails closed when an ordinary mesh omits its reason or path attribution', () => {
    const base = makeValidBaselineInventory();
    const missingReasonInv: SceneGeometryInventory = {
      ...base,
      objects: base.objects.map((o) => (o.objectKey === 'entity:3' ? { ...o, reason: '   ' } : o)),
    };
    const res = validateSceneGeometryInventory(missingReasonInv, {
      expectedObjectKeys: ['entity:1', 'entity:2', 'entity:3'],
    });
    expect(res.ok).toBe(false);
    expect(res.firstFailure).toMatchObject({
      code: 'missing-ordinary-reason',
      objectKey: 'entity:3',
      assetId: 'locomotive',
    });
  });

  it('Falsifier 2 (R1): correlates heterogeneous per-instance GPU indirect draw pairs across non-zero byte offsets, fallback draws, and zero-triangle outputs with strict 4-tier sum identity', () => {
    // 10 bridge arches in one batch spanning 690..38274 real triangles + 1 fallback instance + 1 zero-triangle instance
    const archTris = [690, 1240, 2918, 4110, 7650, 11420, 16890, 22410, 30150, 38274, 0, 0];
    const fbTris = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 48672, 0];
    const rowToObjectId = Uint32Array.from({ length: 12 }, (_, i) => i + 1);
    const meshesById = new Map<MeshId, CachedMeshRecord>([[1 as MeshId, makeTestMesh(1, 48672)]]);
    const objs = new Map<number, DirectRowIndirectObjectInfo>();
    const draws: ClusterLodPreparedInstanceDraw[] = [];
    for (let i = 0; i < 12; i++) {
      objs.set(i + 1, makeTestObj(1));
      draws.push({
        instanceKey: `main:${i + 1}`,
        batchKey: 'main:m1:g3:t2:c0',
        capacityTier: 2,
        objectId: i + 1,
        sceneRow: i,
        objFlags: OBJ_FLAG_VISIBLE,
        meshId: 1 as MeshId,
        materialId: 1 as MaterialId,
        shaderProgramId: 1 as ShaderProgramId,
        renderStateBits: 0,
        vertexLayoutId: 1,
        vertexStrideBytes: 48,
        hasSplitStreams: false,
        outputCapacity: 98304,
        fallbackIndexCount: 48672 * 3,
        selectedIndexBuffer: 10 as BufferId,
        selectedFirstIndex: i * 98304,
        fallbackIndexBuffer: 11 as BufferId,
        drawPairBuffer: 12 as BufferId,
        selectedDrawByteOffset: i * 40,
        fallbackDrawByteOffset: i * 40 + 20,
        debugTriOffset: 0,
        rowSliceBuffer: 13 as BufferId,
        rowSliceByteOffset: i * 256,
        cutChanged: false,
      });
    }

    const plan: ClusterLodPreparedViewPlan = {
      viewKey: 'main',
      isShadow: false,
      active: true,
      initShaderId: 1 as ShaderProgramId,
      decideShaderId: 2 as ShaderProgramId,
      emitShaderId: 3 as ShaderProgramId,
      finishShaderId: 4 as ShaderProgramId,
      debugRasterShaderId: 5 as ShaderProgramId,
      dummyDebugBuffer: 0 as BufferId,
      maxLodLevel: 4,
      draws,
      dispatches: [
        {
          batchKey: 'main:m1:g3:t2:c0',
          tierIndex: 2,
          asset: { meshId: 1 as MeshId, generation: 3, staticBufferBytes: 1048576 } as never,
          batchSize: 12,
          decisionStrideU32: 64,
          outputStrideU32: 98304,
          debugTriStride: 0,
          emitDebugMeta: false,
          batchUniformBytes: new Uint8Array(16),
          selectParamsBuffer: 1 as BufferId,
          decisionsBuffer: 2 as BufferId,
          countersBuffer: 3 as BufferId,
          outputIndexBuffer: 10 as BufferId,
          drawPairsBuffer: 12 as BufferId,
          debugBufferForEmit: 0 as BufferId,
        },
      ],
      failedObjectIds: [],
      diagnostics: {
        view: 'main',
        isShadow: false,
        active: true,
        batchCount: 1,
        tierInstanceCounts: [0, 0, 12, 0],
        viewBatchBufferBytes: 4096,
        cpuCutEvalMs: 0,
        cpuPrepareMs: 0,
        admittedInstances: 12,
        rejectedInstances: 0,
        candidateClusters: 1200,
        selectedClusters: 400,
        submittedTriangles: 999999, // Deliberately different CPU estimate to prove GPU readback wins
        overflowFallbacks: 0,
        indexCopyBytes: 0,
        activeLevelHistogram: [12],
      },
    };

    const instances = archTris.map((selT, slot) => {
      const fbT = fbTris[slot] ?? 0;
      return {
        batchSlot: slot,
        usedIndices: selT * 3,
        failedFlag: fbT > 0 ? 1 : 0,
        selectedClusters: selT > 0 ? 8 : 0,
        emittedTriangles: selT,
        selectedIndexCount: selT * 3,
        selectedInstanceCount: 1,
        selectedFirstIndex: slot * 98304,
        selectedTriangles: selT,
        fallbackIndexCount: fbT * 3,
        fallbackInstanceCount: fbT > 0 ? 1 : 0,
        fallbackFirstIndex: 0,
        fallbackTriangles: fbT,
        overflowed: fbT > 0,
      };
    });
    const totalSelIdx = instances.reduce((s, x) => s + x.selectedIndexCount, 0);
    const totalFbIdx = instances.reduce((s, x) => s + x.fallbackIndexCount, 0);

    const gpuSnap: ClusterLodGpuReadbackSnapshot = {
      frameCounter: 1,
      traversalCountSource: 'table-length-estimate',
      estimatedVisitedNodes: 120,
      estimatedCandidateClusters: 1200,
      selectedClusters: 80,
      emittedTriangles: totalSelIdx / 3,
      submittedIndices: totalSelIdx,
      fallbackIndices: totalFbIdx,
      fallbackInstances: 1,
      queuePeak: 114822,
      selectedIndexBytes: totalSelIdx * 4,
      views: [
        {
          view: 'main',
          isShadow: false,
          traversalCountSource: 'table-length-estimate',
          estimatedVisitedNodes: 120,
          estimatedCandidateClusters: 1200,
          selectedClusters: 80,
          emittedTriangles: totalSelIdx / 3,
          submittedIndices: totalSelIdx,
          fallbackIndices: totalFbIdx,
          fallbackInstances: 1,
          queuePeak: 114822,
          selectedIndexBytes: totalSelIdx * 4,
          batches: [
            {
              view: 'main',
              batchKey: 'main:m1:g3:t2:c0',
              meshId: 1 as MeshId,
              generation: 3,
              tierIndex: 2,
              instanceCount: 12,
              traversalCountSource: 'table-length-estimate',
              estimatedVisitedNodes: 120,
              estimatedCandidateClusters: 1200,
              selectedClusters: 80,
              emittedTriangles: totalSelIdx / 3,
              submittedIndices: totalSelIdx,
              fallbackIndices: totalFbIdx,
              fallbackInstances: 1,
              queuePeak: 114822,
              selectedIndexBytes: totalSelIdx * 4,
              instances,
            },
          ],
        },
      ],
    };

    const clController = {
      hasAsset: () => true,
      getAsset: () => ({ generation: 3, staticBufferBytes: 1048576 }),
      checkObjectAdmission: () => ({ eligible: true }),
    } as unknown as ClusterLodController;

    const inv = buildSceneGeometryInventory({
      width: 64,
      height: 64,
      cameraViewProj: makeIdentityViewProj(),
      deferredPath: true,
      requestedClusterLod: true,
      requestedVisibilityBuffer: false,
      rowToObjectId,
      resolveObject: (id) => objs.get(id),
      meshesById,
      materialsById: new Map(),
      materialMetaById: new Map(),
      clusterLodController: clController,
      clusterLodDiagnostics: undefined,
      clusterLodMainPlan: plan,
      clusterLodGpuReadback: gpuSnap,
      visibilityBufferDiagnostics: undefined,
      resolveObjectProvenance: (id) => ({
        objectKey: `arch:${id}`,
        category: 'arch',
        assetId: 'arch',
        resourceKey: 'asset-handle:1',
        gpuAllocationKey: 'gpu-mesh:1',
        assetRevision: 3,
        hasClusterPayload: true,
        downloadedSourceBytes: 5171792,
      }),
    });

    expect(inv.submittedDraws.counterSource).toBe('gpu-readback');
    expect(inv.objects.slice(0, 10).map((o) => o.cost.submittedTriangles)).toEqual(
      archTris.slice(0, 10),
    );
    // Slot 10 overflowed to fallback (48,672 triangles at byte offset 420)
    expect(inv.objects[10]?.actualPath).toBe('fallback-ordinary');
    expect(inv.objects[10]?.drawRecords[0]?.drawKind).toBe('cluster-fallback-indirect');
    expect(inv.objects[10]?.drawRecords[0]?.indirectByteOffset).toBe(10 * 40 + 20);
    expect(inv.objects[10]?.cost.submittedTriangles).toBe(48672);
    // Slot 11 emitted zero triangles (never artificially floored to 1)
    expect(inv.objects[11]?.actualPath).toBe('cluster-lod-gbuffer');
    expect(inv.objects[11]?.cost.submittedTriangles).toBe(0);

    const expectedSelectedSum = archTris.reduce((a, b) => a + b, 0);
    expect(inv.submittedDraws.clusterSubmittedTriangles).toBe(expectedSelectedSum);
    expect(inv.submittedDraws.fallbackSubmittedTriangles).toBe(48672);
    expect(inv.submittedDraws.submittedTriangles).toBe(expectedSelectedSum + 48672);
    expect(inv.byCategory.arch?.submittedTriangles).toBe(expectedSelectedSum + 48672);
    expect(validateSceneGeometryInventory(inv).ok).toBe(true);

    // Negative control: corrupt summary total by 1 triangle -> 4-tier consistency fails closed
    const tampered: SceneGeometryInventory = {
      ...inv,
      submittedDraws: {
        ...inv.submittedDraws,
        submittedTriangles: inv.submittedDraws.submittedTriangles + 1,
      },
    };
    const tamperedRes = validateSceneGeometryInventory(tampered);
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.firstFailure?.code).toBe('triangle-count-mismatch');
  });

  it('Falsifier 3 (R2): fails closed on culled objects with stale pixels, non-closed path+sky sums, main-pass depth mismatches, co-depth overdraw, and unavailable receipts', () => {
    const base = makeValidBaselineInventory();
    const culledLeakInv: SceneGeometryInventory = {
      ...base,
      objects: [
        ...base.objects,
        {
          ...(base.objects[0] as SceneGeometryObjectRecord),
          objectKey: 'entity:99',
          actualPath: 'culled',
          inMainFrustum: false,
          drawRecords: [],
          cost: {
            counterSource: 'gpu-readback',
            drawRecordCount: 0,
            submittedTriangles: 0,
            indexCopyBytes: 0,
            visiblePixels: 100,
          },
        },
      ],
      visiblePixels: {
        ...base.visiblePixels,
        culledObjectPixels: 100,
        skyPixels: 100,
      },
    };
    const leakRes = validateSceneGeometryInventory(culledLeakInv, { requireVisiblePixels: true });
    expect(leakRes.ok).toBe(false);
    expect(leakRes.failures.map((f) => f.code)).toContain('culled-object-has-visible-pixels');
    expect(leakRes.failures.map((f) => f.code)).toContain('pixel-partition-mismatch');

    // 4-word rgba32uint packed main-depth + hit-count decoding & negative controls
    // 2x2 image, 256B row stride:
    // (0,0): sky [0, 0, 0, 0]
    // (1,0): obj 101 clean single hit [101, 1, 1 | (1<<24), 0x3f000000]
    // (0,1): obj 101 co-depth double hit (coarse+fine overlap!) [101, 1, 2 | (1<<24), 0x3f000000]
    // (1,1): mainDepth unmatched geometry [0, 0, 1<<24 | 1<<25, 0x3f000000]
    const rgba32 = new Uint8Array(2 * 256);
    const dv = new DataView(rgba32.buffer);
    dv.setUint32(16, 101, true);
    dv.setUint32(20, 1, true);
    dv.setUint32(24, 1 | (1 << 24), true);
    dv.setUint32(256, 101, true);
    dv.setUint32(260, 1, true);
    dv.setUint32(264, 2 | (1 << 24), true);
    dv.setUint32(272, 0, true);
    dv.setUint32(276, 0, true);
    dv.setUint32(280, (1 << 24) | (1 << 25), true);

    const decoded = decodeGeometryRoutingPixelReadback(rgba32, 2, 2, 256);
    expect(decoded.mainPassDepthVerified).toBe(true);
    expect(decoded.skyPixels).toBe(1);
    expect(decoded.frontSurfaceOverdrawPixels).toBe(1);
    expect(decoded.maxPixelHitCount).toBe(2);
    expect(decoded.mainDepthUnmatchedPixels).toBe(1);

    const overdrawInv: SceneGeometryInventory = {
      ...base,
      visiblePixels: {
        ...base.visiblePixels,
        frontSurfaceOverdrawPixels: 42,
        maxPixelHitCount: 2,
      },
    };
    const overdrawRes = validateSceneGeometryInventory(overdrawInv, {
      requireVisiblePixels: true,
      maxFrontSurfaceOverdrawPixels: 0,
    });
    expect(overdrawRes.ok).toBe(false);
    expect(overdrawRes.firstFailure?.code).toBe('co-depth-overdraw-detected');

    const staleReceiptInv: SceneGeometryInventory = {
      ...base,
      receiptIdentity: {
        frameId: 3,
        deviceGeneration: 1,
        graphGeneration: 1,
        status: 'unavailable',
        reason: 'device-generation-mismatch',
      },
    };
    const staleRes = validateSceneGeometryInventory(staleReceiptInv, {
      requireMatchedReceipt: true,
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.firstFailure?.code).toBe('stale-or-mismatched-receipt');
  });

  it('Falsifier 4 (R3): enforces explicit disjoint 2v2 A/A and 6v6 ABBA group partitioning and rejects single middle-frame faults', () => {
    const aaSchedule = buildBenchmarkSchedule('aa');
    const aaWindows = [21.2, 26.9, 27.8, 26.9].map((p50, idx) => ({
      ...aaSchedule[idx],
      p50,
    }));
    const { groupA, groupB } = partitionDisjointBenchmarkGroups(aaWindows, 'aa');
    expect(groupA.map((w) => w.p50)).toEqual([21.2, 26.9]);
    expect(groupB.map((w) => w.p50)).toEqual([26.9, 27.8]);
    expect(computePercentiles(groupA.map((w) => w.p50)).p50).toBe(21.2);
    expect(computePercentiles(groupB.map((w) => w.p50)).p50).toBe(26.9);

    const abbaSchedule = buildBenchmarkSchedule('abba');
    const abbaParts = partitionDisjointBenchmarkGroups(abbaSchedule, 'abba');
    expect(abbaParts.groupA).toHaveLength(6);
    expect(abbaParts.groupB).toHaveLength(6);
    expect(abbaParts.groupA.every((w) => w.vb === false)).toBe(true);
    expect(abbaParts.groupB.every((w) => w.vb === true)).toBe(true);

    // Middle-frame fault that recovered by the final frame MUST still invalidate the window
    const recoveredEndButMiddleFaulted = {
      width: 1600,
      height: 900,
      resizeCount: 0,
      readbackOccurred: false,
      actualVb: true,
      actualClusterLod: true,
      effectiveTemporalMode: 'fxaa',
      effectiveSsrStatus: 'not-requested',
      unreadyPresentationFrames: 0,
      failedCompletionFrames: 0,
      pathMismatchFrames: 1, // Single middle frame flipped path, final frame recovered!
      qualityMismatchFrames: 0,
      graphOrDeviceMismatchFrames: 0,
      unexpectedFallbacks: 0,
      completedIntervals: new Array(240).fill(16.6),
    };
    const live = {
      ...recoveredEndButMiddleFaulted,
      pathMismatchFrames: 0,
      executionThread: 'worker',
      streamingMode: 'live-streaming',
      streamingStats: { gpuDispatchDelta: 2, withinGpuBudget: true },
    };
    const expected = {
      width: 1600,
      height: 900,
      frames: 240,
      vb: true,
      enabled: true,
      executionThread: 'worker',
      streamingMode: 'live-streaming',
    };
    expect(validateWindowIntegrity(live, expected).valid).toBe(true);
    expect(
      validateWindowIntegrity({ ...live, executionThread: 'main' }, expected).invalidReasons,
    ).toContain('execution-thread-mismatch');
    expect(
      validateWindowIntegrity({ ...live, streamingStats: { gpuDispatchDelta: 0 } }, expected)
        .invalidReasons,
    ).toContain('no-live-gpu-dispatch');
    expect(
      validateWindowIntegrity(live, { ...expected, streamingMode: 'frozen-resident' })
        .invalidReasons,
    ).toContain('unexpected-streaming-dispatch');
    const integrity = validateWindowIntegrity(recoveredEndButMiddleFaulted, {
      width: 1600,
      height: 900,
      frames: 240,
      vb: true,
      enabled: true,
      aa: 'fxaa',
      ssr: 'not-requested',
    });
    expect(integrity.valid).toBe(false);
    expect(integrity.invalidReasons).toContain('per-frame-path-mismatch:1');
  });

  it('Falsifier 5 (R4): deduplicates unique assets strictly by resource handle + revision + GPU allocation identity and separates 4 byte columns', () => {
    // Objects 1 & 2 share display label "house" but come from DIFFERENT resource handles & GPU allocations -> 2 unique assets
    // Objects 3 & 4 share display label "arch" AND the SAME resource handle + GPU allocation -> 1 unique asset (instanceCount = 2)
    // Objects 5 & 6 are distinct runtime-merged forest cells derived from ONE shared sourceDownloadKey ("spruce.bin" = 9480 B)
    const rowToObjectId = Uint32Array.from([1, 2, 3, 4, 5, 6]);
    const meshesById = new Map<MeshId, CachedMeshRecord>([
      [1 as MeshId, makeTestMesh(1, 100)],
      [2 as MeshId, makeTestMesh(2, 120)],
      [3 as MeshId, makeTestMesh(3, 500)],
      [5 as MeshId, makeTestMesh(5, 300)],
      [6 as MeshId, makeTestMesh(6, 350)],
    ]);
    const objs = new Map<number, DirectRowIndirectObjectInfo>([
      [1, makeTestObj(1, 2000)],
      [2, makeTestObj(2, 2000)],
      [3, makeTestObj(3, 2000)],
      [4, makeTestObj(3, 2000)],
      [5, makeTestObj(5, 2000)],
      [6, makeTestObj(6, 2000)],
    ]);
    const clController = {
      hasAsset: () => false,
      getAsset: () => undefined,
      checkObjectAdmission: () => ({ eligible: false, reason: 'disabled' }),
    } as unknown as ClusterLodController;

    const inv = buildSceneGeometryInventory({
      width: 32,
      height: 32,
      cameraViewProj: makeIdentityViewProj(),
      deferredPath: true,
      requestedClusterLod: false,
      requestedVisibilityBuffer: false,
      rowToObjectId,
      resolveObject: (id) => objs.get(id),
      meshesById,
      materialsById: new Map(),
      materialMetaById: new Map(),
      clusterLodController: clController,
      clusterLodDiagnostics: undefined,
      clusterLodMainPlan: undefined,
      visibilityBufferDiagnostics: undefined,
      transientInFlightPeakBytes: 65536,
      resolveObjectProvenance: (id) => {
        if (id === 1 || id === 2) {
          return {
            objectKey: `house-inst:${id}`,
            category: 'building',
            assetId: 'house', // Identical display label!
            resourceKey: `asset-handle:${100 + id}`, // Distinct handles!
            gpuAllocationKey: `gpu-mesh:${id}`,
            sourceDownloadKey: `house_${id}.bin`,
            assetRevision: 1,
            downloadedSourceBytes: 10000 * id,
            decodedOrGeneratedBytes: 12000 * id,
          };
        }
        if (id === 3 || id === 4) {
          return {
            objectKey: `arch-inst:${id}`,
            category: 'bridge',
            assetId: 'arch',
            resourceKey: 'asset-handle:300',
            gpuAllocationKey: 'gpu-mesh:3',
            sourceDownloadKey: 'arch.bin',
            assetRevision: 1,
            downloadedSourceBytes: 50000,
            decodedOrGeneratedBytes: 60000,
          };
        }
        return {
          objectKey: `forest-cell:${id}`,
          category: 'vegetation',
          assetId: `cell_${id}`,
          resourceKey: `asset-handle:${500 + id}`,
          gpuAllocationKey: `gpu-mesh:${id}`,
          sourceDownloadKey: 'spruce.bin', // Shared downloaded prototype!
          assetRevision: 1,
          downloadedSourceBytes: 9480,
          decodedOrGeneratedBytes: 200000,
        };
      },
    });

    // 2 houses + 1 arch + 2 forest cells = 5 unique resources
    expect(inv.uniqueAssets.totalAssets).toBe(5);
    expect(inv.byCategory.building?.uniqueAssets).toBe(2);
    expect(inv.byCategory.building?.downloadedSourceBytes).toBe(30000);
    expect(inv.byCategory.bridge?.uniqueAssets).toBe(1);
    expect(inv.byCategory.bridge?.downloadedSourceBytes).toBe(50000);
    expect(inv.byCategory.bridge?.expandedSourceTriangles).toBe(1000);
    // Shared spruce.bin counted ONCE (9,480 B) in downloadedSourceBytes, while decodedOrGeneratedBytes sums both cells (400,000 B)
    expect(inv.byCategory.vegetation?.uniqueAssets).toBe(2);
    expect(inv.byCategory.vegetation?.downloadedSourceBytes).toBe(9480);
    expect(inv.byCategory.vegetation?.fileBytes).toBe(9480);
    expect(inv.byCategory.vegetation?.decodedOrGeneratedBytes).toBe(400000);
    expect(inv.uniqueAssets.totalDownloadedSourceBytes).toBe(30000 + 50000 + 9480);
    expect(inv.uniqueAssets.totalDecodedOrGeneratedBytes).toBe(36000 + 60000 + 400000);
    expect(inv.uniqueAssets.totalTransientInFlightPeakBytes).toBe(65536);
  });

  it('extracts raw unpatched hardware hit counts from bits 26..31 even when bits 0..7 were silhouette-patched', () => {
    // 2x2 image, 256-byte row alignment
    const bytes = new Uint8Array(256 * 2);
    const dv = new DataView(bytes.buffer);
    // (0,0): inside mask, rawHits = 1
    dv.setUint32(0 + 8, (1 << 26) | 1, true);
    // (1,0): outside mask, rawHits = 0
    dv.setUint32(16 + 8, 0, true);
    // (0,1): inside mask, patched opaqueHits=1 in bits 0..7 BUT rawHits=0 in bits 26..31 -> missing hole!
    dv.setUint32(256 + 8, 1, true);
    // (1,1): inside mask, rawHits = 2 -> duplicate overlap!
    dv.setUint32(256 + 16 + 8, (2 << 26) | 2, true);

    const raw = extractRawUnpatchedRoutingHitCounts(bytes, 2, 2, 256);
    expect(Array.from(raw)).toEqual([1, 0, 0, 2]);

    const mask = new Uint8Array([1, 0, 1, 1]);
    const check = verifyRawRoutingHitsAgainstReferenceMask(raw, mask, 2, 2);
    expect(check.ok).toBe(false);
    expect(check.referenceCoveredPixels).toBe(3);
    expect(check.exactOneHitInsideMaskPixels).toBe(1);
    expect(check.zeroHitOutsideMaskPixels).toBe(1);
    expect(check.missingHoleInsideMaskPixels).toBe(1);
    expect(check.duplicateOverlapInsideMaskPixels).toBe(1);
    expect(check.maxRawHitCount).toBe(2);
    expect(check.firstViolation).toEqual({
      x: 0,
      y: 1,
      expectedHits: 1,
      actualRawHits: 0,
      kind: 'missing-hole',
    });
  });
});
