import { buildClusterLod, createTwoToneGabledHouseMesh } from '@forgeax/engine-import';
import { buildClusterLodStreamingPackage, decodeClusterLodRootPack } from '@forgeax/engine-pack';
import { ok, type SceneGeometryInventory } from '@forgeax/engine-render-kernel';
import {
  CLUSTER_LOD_VIEW_BIT_MAIN,
  CLUSTER_LOD_VIEW_BIT_SHADOW,
  decodeDualViewGpuStreamingPageRequests,
  evaluateDualViewCpuStreamingPageRequests,
} from '@forgeax/engine-shader/feature-cluster-lod';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  assertFiniteDualViews,
  auditFullSceneFrameSequence,
  EcsClusterLodFullSceneDemandDriver,
  type FullSceneFrameAuditInput,
} from '../ecs-cluster-lod-fullscene-demand';
import { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';

function makeValidMockInventory(opts?: {
  omitCatenary?: boolean;
  house2MatIds?: readonly [number, number];
}): SceneGeometryInventory {
  const matIds = opts?.house2MatIds ?? [101, 202];
  const houseObj: SceneGeometryInventory['objects'][number] = {
    objectKey: 'entity:10',
    entityId: 10,
    name: 'multi:s05_block_b_duplex#1',
    category: 'multi',
    assetId: 's05_block_b_duplex',
    resourceKey: 'clstream:2@g4',
    gpuAllocationKey: 'clstream:2@g4',
    sourceDownloadKey: 's05_block_b_duplex.fxcr',
    assetRevision: 4,
    hasClusterPayload: true,
    downloadedSourceBytes: 12000,
    decodedOrGeneratedBytes: 18000,
    gpuAllocatedBytes: 24000,
    transientInFlightPeakBytes: 0,
    fileBytes: 12000,
    residentBytes: 24000,
    sourceTriangles: 512,
    submeshCount: 2,
    requestedPath: 'cluster-lod-gbuffer',
    actualPath: 'cluster-lod-gbuffer',
    resolvedGeometryPath: 'cluster-lod-gbuffer',
    inMainFrustum: true,
    choiceBasis: 'cluster-lod-admitted',
    reason: '',
    cost: {
      counterSource: 'gpu-readback',
      drawRecordCount: 2,
      submittedTriangles: 512,
      indexCopyBytes: 0,
      visiblePixels: 1200,
      frontSurfaceOverdrawPixels: 0,
    },
    drawRecords: [
      {
        objectId: 1,
        sceneRow: 0,
        submeshIndex: 0,
        materialSlot: 0,
        materialId: matIds[0],
        actualPath: 'cluster-lod-gbuffer',
        drawKind: 'cluster-selected-indirect',
        batchKey: 'b0',
        batchSlot: 2,
        triangleCount: 384,
        counterSource: 'gpu-readback',
        visiblePixels: 820,
      },
      {
        objectId: 1,
        sceneRow: 1,
        submeshIndex: 1,
        materialSlot: 1,
        materialId: matIds[1],
        actualPath: 'cluster-lod-gbuffer',
        drawKind: 'cluster-selected-indirect',
        batchKey: 'b1',
        batchSlot: 3,
        triangleCount: 128,
        counterSource: 'gpu-readback',
        visiblePixels: 380,
      },
    ],
  };

  const objects: SceneGeometryInventory['objects'][number][] = [houseObj];
  if (!opts?.omitCatenary) {
    objects.push({
      objectKey: 'entity:20',
      entityId: 20,
      name: 'rail:catenary#0',
      category: 'rail',
      assetId: 'catenary',
      resourceKey: 'mesh:catenary',
      gpuAllocationKey: 'mesh:catenary',
      sourceDownloadKey: 'catenary.bin',
      assetRevision: 1,
      hasClusterPayload: false,
      downloadedSourceBytes: 583200,
      decodedOrGeneratedBytes: 583200,
      gpuAllocatedBytes: 583200,
      transientInFlightPeakBytes: 0,
      fileBytes: 583200,
      residentBytes: 583200,
      sourceTriangles: 5400,
      submeshCount: 1,
      requestedPath: 'ordinary-gbuffer',
      actualPath: 'ordinary-gbuffer',
      resolvedGeometryPath: 'ordinary-gbuffer',
      inMainFrustum: true,
      choiceBasis: 'ordinary-mesh',
      reason: 'ordinary-thin-catenary-wire-unbaked-in-s01',
      cost: {
        counterSource: 'gpu-readback',
        drawRecordCount: 1,
        submittedTriangles: 5400,
        indexCopyBytes: 0,
        visiblePixels: 420,
        frontSurfaceOverdrawPixels: 0,
      },
      drawRecords: [
        {
          objectId: 2,
          sceneRow: 2,
          submeshIndex: 0,
          materialSlot: 0,
          materialId: 303,
          actualPath: 'ordinary-gbuffer',
          drawKind: 'ordinary-direct',
          batchKey: 'b2',
          batchSlot: 0,
          triangleCount: 5400,
          counterSource: 'gpu-readback',
          visiblePixels: 420,
        },
      ],
    });
  }

  const ordTris = opts?.omitCatenary ? 0 : 5400;
  const ordPixels = opts?.omitCatenary ? 0 : 420;
  return {
    width: 320,
    height: 180,
    requestedRenderPath: 'deferred',
    requestedClusterLod: true,
    requestedVisibilityBuffer: false,
    activeVisibilityBuffer: false,
    uniqueAssets: {
      totalAssets: objects.length,
      clusterAssets: 1,
      ordinaryAssets: opts?.omitCatenary ? 0 : 1,
      totalDownloadedSourceBytes: 12000 + (opts?.omitCatenary ? 0 : 583200),
      totalDecodedOrGeneratedBytes: 18000 + (opts?.omitCatenary ? 0 : 583200),
      totalGpuAllocatedBytes: 24000 + (opts?.omitCatenary ? 0 : 583200),
      clusterGpuAllocatedBytes: 24000,
      ordinaryGpuAllocatedBytes: opts?.omitCatenary ? 0 : 583200,
      totalTransientInFlightPeakBytes: 0,
      totalFileBytes: 12000 + (opts?.omitCatenary ? 0 : 583200),
      clusterFileBytes: 12000,
      ordinaryFileBytes: opts?.omitCatenary ? 0 : 583200,
      totalResidentBytes: 24000 + (opts?.omitCatenary ? 0 : 583200),
      clusterResidentBytes: 24000,
      ordinaryResidentBytes: opts?.omitCatenary ? 0 : 583200,
      assets: [],
    },
    expandedSource: {
      totalObjects: objects.length,
      clusterObjects: 1,
      ordinaryObjects: opts?.omitCatenary ? 0 : 1,
      expandedSourceTriangles: 512 + ordTris,
      clusterExpandedTriangles: 512,
      ordinaryExpandedTriangles: ordTris,
      clusterObjectRatio: 1 / objects.length,
      clusterTriangleRatio: 512 / (512 + ordTris),
    },
    submittedDraws: {
      counterSource: 'gpu-readback',
      activeObjects: objects.length,
      culledObjects: 0,
      drawRecordCount: opts?.omitCatenary ? 2 : 3,
      clusterDrawRecords: 2,
      ordinaryDrawRecords: opts?.omitCatenary ? 0 : 1,
      fallbackDrawRecords: 0,
      submittedTriangles: 512 + ordTris,
      clusterSubmittedTriangles: 512,
      ordinarySubmittedTriangles: ordTris,
      fallbackSubmittedTriangles: 0,
      indexCopyBytes: 0,
      byActualPath: {
        'cluster-lod-gbuffer': { objects: 1, draws: 2, triangles: 512 },
        ...(opts?.omitCatenary
          ? {}
          : { 'ordinary-gbuffer': { objects: 1, draws: 1, triangles: 5400 } }),
      },
    },
    visiblePixels: {
      available: true,
      counterSource: 'gpu-readback',
      width: 320,
      height: 180,
      totalViewportPixels: 57600,
      skyPixels: 57600 - (1200 + ordPixels),
      skyRatio: (57600 - (1200 + ordPixels)) / 57600,
      geometryPixels: 1200 + ordPixels,
      geometryRatio: (1200 + ordPixels) / 57600,
      unattributedGeometryPixels: 0,
      culledObjectPixels: 0,
      mainPassDepthVerified: true,
      mainDepthUnmatchedPixels: 0,
      mainPassOmittedPixels: 0,
      frontSurfaceOverdrawPixels: 0,
      maxPixelHitCount: 1,
      conflictingAttributionPixels: 0,
      byActualPath: {
        'cluster-lod-gbuffer': 1200,
        ...(opts?.omitCatenary ? {} : { 'ordinary-gbuffer': 420 }),
      },
    },
    byCategory: {
      multi: {
        uniqueAssets: 1,
        downloadedSourceBytes: 12000,
        decodedOrGeneratedBytes: 18000,
        gpuAllocatedBytes: 24000,
        transientInFlightPeakBytes: 0,
        fileBytes: 12000,
        residentBytes: 24000,
        objects: 1,
        expandedSourceTriangles: 512,
        activeObjects: 1,
        culledObjects: 0,
        drawRecords: 2,
        submittedTriangles: 512,
        visiblePixels: 1200,
      },
      ...(opts?.omitCatenary
        ? {}
        : {
            rail: {
              uniqueAssets: 1,
              downloadedSourceBytes: 583200,
              decodedOrGeneratedBytes: 583200,
              gpuAllocatedBytes: 583200,
              transientInFlightPeakBytes: 0,
              fileBytes: 583200,
              residentBytes: 583200,
              objects: 1,
              expandedSourceTriangles: 5400,
              activeObjects: 1,
              culledObjects: 0,
              drawRecords: 1,
              submittedTriangles: 5400,
              visiblePixels: 420,
            },
          }),
    },
    objects,
  };
}

describe('VG07 S05 dual-view demand evaluation & 3-bad-sample first-bad-frame auditor', () => {
  it('separates main-view cone demands from off-screen directional-light shadow cascade demands and round-trips packed GPU records', () => {
    const views = [
      {
        kind: 'main' as const,
        position: [5.4, 30.4, 19.6] as const,
        forward: [0.18, 0.31, -0.93] as const,
        coneOrCascadeParam: 0.45,
        lodScale: 960,
        targetPixelsPerEdge: 1.5,
        weight: 1.0,
        maxDistance: 1200,
      },
      {
        kind: 'shadow' as const,
        position: [12, 42, -16] as const,
        forward: [0.84, -0.54, -0.33] as const,
        coneOrCascadeParam: 92,
        lodScale: 14.5,
        targetPixelsPerEdge: 1.8,
        weight: 0.72,
        maxDistance: 220,
      },
    ];

    const instances = [
      // Ahead in main view cone
      {
        assetIndex: 0,
        assetGeneration: 1,
        worldCenter: [10, 35, -18] as const,
        worldQuat: [0, 0, 0, 1] as const,
        maxScale: 1,
        groupPages: [
          {
            groupIndex: 0,
            sphere: [0, 0, 0, 8] as const,
            error: 0.4,
            pageId: 0,
            isResident: false,
          },
        ],
      },
      // Off-screen western ridge behind/left of camera (cos < -0.2), upstream along -lightDir
      {
        assetIndex: 1,
        assetGeneration: 1,
        worldCenter: [-150, 78, 50] as const,
        worldQuat: [0, 0.3826834, 0, 0.9238795] as const,
        maxScale: 2.5,
        groupPages: [
          {
            groupIndex: 1,
            sphere: [0, 4, 0, 9] as const,
            error: 0.35,
            pageId: 2,
            isResident: false,
          },
        ],
      },
    ];

    const batch = evaluateDualViewCpuStreamingPageRequests(views, instances, 256);
    expect(batch.missingPageRequests).toHaveLength(2);
    expect(batch.unsatisfiedGroupCount).toBe(2);
    expect(batch.shadowOnlyDemandedPageCount).toBe(1);

    const aheadReq = batch.missingPageRequests.find((r) => r.assetIndex === 0);
    const offscreenShadowReq = batch.missingPageRequests.find((r) => r.assetIndex === 1);
    expect((aheadReq?.viewMask ?? 0) & CLUSTER_LOD_VIEW_BIT_MAIN).toBe(CLUSTER_LOD_VIEW_BIT_MAIN);
    expect(offscreenShadowReq?.viewMask).toBe(CLUSTER_LOD_VIEW_BIT_SHADOW);

    // Verify 16-byte GPU record decoder merges main + shadow view bits identically
    const hdr = new Uint32Array([2, 0, 64, 2, 2, 0, 0, 0]);
    const recs = new Uint32Array([
      0,
      1 | (CLUSTER_LOD_VIEW_BIT_MAIN << 24),
      0 | (0 << 16),
      4096,
      0,
      1 | (CLUSTER_LOD_VIEW_BIT_SHADOW << 24),
      0 | (0 << 16),
      2048,
    ]);
    const dec = decodeDualViewGpuStreamingPageRequests(hdr, recs);
    expect(dec.missingPageRequests).toHaveLength(1);
    expect(dec.missingPageRequests[0]?.viewMask).toBe(
      CLUSTER_LOD_VIEW_BIT_MAIN | CLUSTER_LOD_VIEW_BIT_SHADOW,
    );
    expect(dec.missingPageRequests[0]?.priority).toBe(4);
  });

  it('pinpoints exact firstBadFrameId for wrong-material, premature fine cut missing page, and missing thin contact wire', () => {
    const expectedObjectKeys = ['entity:10', 'entity:20'];
    const expectedMats = new Map<string, readonly string[]>([['entity:10', ['0:101', '1:202']]]);
    const makeGoodFrame = (frameId: number): FullSceneFrameAuditInput => ({
      frameId,
      inventory: makeValidMockInventory(),
      expectedObjectKeys,
      expectedMaterialBindings: expectedMats,
      requiredVisibleOrdinaryObjectKeys: ['entity:20'],
      streamedAssets: [
        {
          assetKey: 'clstream:2',
          publishedUsedPageIds: [0, 1],
          expandedGroupCount: 1,
          groupRequiredPages: [
            [0, 1],
            [0, 1, 2],
          ],
        } as unknown as NonNullable<FullSceneFrameAuditInput['streamedAssets']>[number],
      ],
      activeExpandedGroupIdsByAsset: new Map([['clstream:2', [0]]]),
    });

    expect(auditFullSceneFrameSequence([makeGoodFrame(10), makeGoodFrame(11)]).ok).toBe(true);

    // 1. Bad sample A: wrong material on frame 12
    const wrongMatSeq = [
      makeGoodFrame(10),
      makeGoodFrame(11),
      {
        ...makeGoodFrame(12),
        inventory: makeValidMockInventory({ house2MatIds: [101, 101] }),
      },
      makeGoodFrame(13),
    ];
    const resMat = auditFullSceneFrameSequence(wrongMatSeq);
    expect(resMat.ok).toBe(false);
    expect(resMat.firstBadFrameId).toBe(12);
    expect(resMat.firstDefectKind).toBe('wrong-material-slot');

    // 2. Bad sample B: premature fine group cut (group 1 cut while page 2 missing) on frame 21
    const prematureCutSeq = [
      makeGoodFrame(20),
      {
        ...makeGoodFrame(21),
        activeExpandedGroupIdsByAsset: new Map([['clstream:2', [0, 1]]]),
      },
      makeGoodFrame(22),
    ];
    const resCut = auditFullSceneFrameSequence(prematureCutSeq);
    expect(resCut.ok).toBe(false);
    expect(resCut.firstBadFrameId).toBe(21);
    expect(resCut.firstDefectKind).toBe('missing-page-premature-fine-cut');

    // 3. Bad sample C: missing thin catenary wire on frame 33
    const missingLineSeq = [
      makeGoodFrame(31),
      makeGoodFrame(32),
      {
        ...makeGoodFrame(33),
        inventory: makeValidMockInventory({ omitCatenary: true }),
      },
    ];
    const resLine = auditFullSceneFrameSequence(missingLineSeq);
    expect(resLine.ok).toBe(false);
    expect(resLine.firstBadFrameId).toBe(33);
    expect(resLine.firstDefectKind).toBe('missing-thin-line-object');
  });

  it('R19: rejects non-finite view parameters (NaN FOV/lodScale/cone cosine) before GPU/CPU evaluation', () => {
    expect(() =>
      assertFiniteDualViews([
        {
          kind: 'main',
          position: [0, 10, 0],
          forward: [0, 0, -1],
          coneOrCascadeParam: Number.NaN,
          lodScale: Number.NaN,
          targetPixelsPerEdge: 1.5,
          weight: 1.0,
          maxDistance: 5600,
        },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      assertFiniteDualViews([
        {
          kind: 'main',
          position: [0, 10, 0],
          forward: [0, 0, 0],
          coneOrCascadeParam: 0.5,
          lodScale: 864,
          targetPixelsPerEdge: 1.5,
          weight: 1.0,
          maxDistance: 5600,
        },
      ]),
    ).toThrow(RangeError);
  });

  it('R17/R18/R20: rejects stale in-flight GPU demand batches (disconnect, disconnect+reconnect, out-of-order, slot generation bump, readback error cleanup), converges stationary under tight budget, and separates retries/re-fetches/GPU-completed visibility', async () => {
    const mesh = createTwoToneGabledHouseMesh({
      gridSegments: 10,
      halfWidth: 2.0,
      halfLength: 2.5,
      eaveHeight: 2.2,
      ridgeHeight: 3.8,
    });
    const built = buildClusterLod(mesh, {
      sourceKey: 'r17-r20-unit/house',
      maxClusterTriangles: 48,
      minClusterTriangles: 24,
      minGroupClusters: 2,
      maxGroupClusters: 4,
    }).unwrap();
    const pkg1 = buildClusterLodStreamingPackage(built.asset, {
      generation: 1,
      targetDetailPages: 3,
      partitionOrder: 'lod-coarse-first',
    });
    const pkg2 = buildClusterLodStreamingPackage(built.asset, {
      generation: 2,
      targetDetailPages: 3,
      partitionOrder: 'lod-coarse-first',
    });
    const rp1 = decodeClusterLodRootPack(pkg1.rootPackBytes).unwrap();
    const template: MeshAsset = {
      kind: 'mesh',
      attributeStorage: 'interleaved',
      vertices: new Float32Array(12),
      indices: new Uint32Array([0, 1, 2]),
      attributes: {
        position: { offset: 0, stride: 48, format: 'float32x3' },
        normal: { offset: 12, stride: 48, format: 'float32x3' },
        uv0: { offset: 24, stride: 48, format: 'float32x2' },
        tangent: { offset: 32, stride: 48, format: 'float32x4' },
      },
      submeshes: [
        {
          indexOffset: 0,
          indexCount: 3,
          materialSlot: 0,
          vertexCount: 3,
          topology: 'triangle-list',
        },
      ],
      materialSlots: [{ slotName: 'wall' }, { slotName: 'roof' }],
      aabb: new Float32Array([...rp1.boundsMin, ...rp1.boundsMax]),
    };

    const controller = new EcsClusterLodStreamingController(
      {
        ensureMesh: () => ok(1 as never),
        removeMesh: () => true,
        registerMeshClusterLod: () => ({ ok: true as const }),
        unregisterMeshClusterLod: () => true,
      },
      { physicalSlotCount: 32 },
    );
    expect(controller.admitMeshRootPack(10, pkg1.rootPackBytes, template, true)).toBeDefined();
    let fetchCount = 0;
    controller.registerPageFetcher(10, async (ctx) => {
      fetchCount++;
      const blob =
        ctx.generation === 2 ? pkg2.detailPageBlobs[ctx.pageId] : pkg1.detailPageBlobs[ctx.pageId];
      if (!blob) throw new Error('missing');
      return blob.slice();
    });

    // Mock GPUDevice allowing deterministic out-of-order / delayed / failing mapAsync control
    const gates: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
    let createdStaging = 0;
    let destroyedStaging = 0;
    let failNextMap = false;
    const makeGpuPayload = (gen: number) => {
      const hdr = new Uint32Array([2, 0, 64, 1, 1, 0, 0, 0]);
      const recs = new Uint32Array(64 * 4);
      recs[0] = 0;
      recs[1] = (gen & 0x00ffffff) | (CLUSTER_LOD_VIEW_BIT_MAIN << 24);
      recs[2] = 0 | (0 << 16);
      recs[3] = 8192;
      recs[4] = 0;
      recs[5] = (gen & 0x00ffffff) | (CLUSTER_LOD_VIEW_BIT_MAIN << 24);
      recs[6] = 1 | (1 << 16);
      recs[7] = 4096;
      return { hdr, recs };
    };
    let nextPayloadGen = 1;
    const mockDevice = {
      createShaderModule: () => ({}),
      createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        }),
        copyBufferToBuffer() {},
        finish: () => ({}),
      }),
      queue: {
        writeBuffer() {},
        submit() {},
      },
      createBuffer: (desc: { label?: string; size: number }) => {
        const isRead = desc.label?.endsWith('-read') ?? false;
        if (isRead) createdStaging++;
        const payload = makeGpuPayload(nextPayloadGen);
        const data =
          desc.label === 'clod-s05-req-hdr-read' ? payload.hdr.buffer : payload.recs.buffer;
        return {
          label: desc.label,
          size: desc.size,
          mapAsync: () => {
            if (failNextMap) return Promise.reject(new Error('injected-readback-failure'));
            return new Promise<void>((resolve, reject) => {
              gates.push({ resolve, reject });
            });
          },
          getMappedRange: () => data,
          unmap() {},
          destroy() {
            if (isRead) destroyedStaging++;
          },
        };
      },
    } as unknown as GPUDevice;

    const driver = new EcsClusterLodFullSceneDemandDriver(controller, {
      demandMode: 'gpu',
      gpuRequestChannelConnected: true,
      maxGpuRequestRecords: 64,
    });
    driver.bindWebGpuDevice(mockDevice);
    driver.setInstances([{ meshKey: 10, worldCenter: [0, 0, -10], maxScale: 1 }]);
    const view = [
      {
        kind: 'main' as const,
        position: [0, 2, 0] as const,
        forward: [0, 0, -1] as const,
        coneOrCascadeParam: 0.4,
        lodScale: 864,
        targetPixelsPerEdge: 1.5,
        weight: 1.0,
        maxDistance: 5600,
      },
    ];

    // 1. In-flight disconnect -> MUST discard stale result & issue 0 fetches!
    const pDisc = driver.stepAsync(view, 1);
    driver.setGpuRequestChannelConnected(false);
    while (gates.length > 0) gates.shift()?.resolve();
    const rDisc = await pDisc;
    expect(rDisc.feedbackStatus).toBe('stale-discarded');
    expect(rDisc.startedFetchesThisStep).toBe(0);
    expect(fetchCount).toBe(0);
    expect(driver.getTelemetry().validRequestGpuBatches).toBe(0);

    // 2. Same-device disconnect + reconnect while batch 1 is in flight -> batch 1 discarded, batch 2 succeeds!
    driver.setGpuRequestChannelConnected(true);
    const pReconnOld = driver.stepAsync(view, 2);
    driver.setGpuRequestChannelConnected(false);
    driver.setGpuRequestChannelConnected(true);
    while (gates.length > 0) gates.shift()?.resolve();
    const rReconnOld = await pReconnOld;
    expect(rReconnOld.feedbackStatus).toBe('stale-discarded');
    expect(rReconnOld.startedFetchesThisStep).toBe(0);

    // 3. Out-of-order completion: batch A dispatched first, batch B dispatched & resolves first -> batch A discarded!
    const pBatchA = driver.stepAsync(view, 3);
    const batchAGates = gates.splice(0, gates.length);
    const pBatchB = driver.stepAsync(view, 4);
    const batchBGates = gates.splice(0, gates.length);
    for (const g of batchBGates) g.resolve();
    const rBatchB = await pBatchB;
    expect(rBatchB.feedbackStatus).toBe('valid-requests');
    const fetchesAfterB = fetchCount;
    for (const g of batchAGates) g.resolve();
    const rBatchA = await pBatchA;
    expect(rBatchA.feedbackStatus).toBe('stale-discarded');
    expect(rBatchA.startedFetchesThisStep).toBe(0);
    expect(fetchCount).toBe(fetchesAfterB);

    // 4. Same-slot generation bump while batch is in flight -> old generation records discarded!
    nextPayloadGen = 1;
    const pOldGen = driver.stepAsync(view, 5);
    expect(controller.admitMeshRootPack(10, pkg2.rootPackBytes, template, true)).toBeDefined();
    while (gates.length > 0) gates.shift()?.resolve();
    const rOldGen = await pOldGen;
    expect(rOldGen.feedbackStatus).toBe('stale-discarded');
    expect(rOldGen.startedFetchesThisStep).toBe(0);

    // 5. Readback mapAsync failure MUST reclaim staging buffers (0 leaked)!
    failNextMap = true;
    await expect(driver.stepAsync(view, 6)).rejects.toThrow('injected-readback-failure');
    expect(destroyedStaging).toBe(createdStaging);
    failNextMap = false;

    // 6. R20: separate submit vs GPU completion + zero transport retries on clean re-fetch after eviction!
    //    Also R18: stationary CPU evaluation converges cleanly with 0 repeated downloads under tight budget!
    driver.setDemandMode('cpu');
    controller.setGpuBudgetBytes(undefined);
    const stepCpu1 = await driver.stepAsync(view, 7);
    expect(stepCpu1.startedFetchesThisStep).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 30));
    controller.prepareBeforeWorldSync();
    let releaseFrameDone!: () => void;
    const frameDonePromise = new Promise<void>((r) => {
      releaseFrameDone = r;
    });
    const receipt = controller.notifyFrameSubmitted(() => frameDonePromise, 7);
    expect(receipt).toBeDefined();
    // Before GPU frame completion, firstSubmittedFrameId is set, firstVisibleFrameId MUST still be null!
    const diagBeforeGpuDone = controller.getAssetDiagnostics(10);
    const p0Before = diagBeforeGpuDone?.pages.find((p) => p.pageId === 0);
    expect(p0Before?.firstSubmittedFrameId).toBe(receipt?.frameId);
    expect(p0Before?.firstVisibleFrameId).toBeNull();
    releaseFrameDone();
    await new Promise((r) => setTimeout(r, 10));
    const diagAfterGpuDone = controller.getAssetDiagnostics(10);
    const p0After = diagAfterGpuDone?.pages.find((p) => p.pageId === 0);
    expect(p0After?.firstGpuCompletedFrameId).toBe(receipt?.frameId);
    expect(p0After?.firstVisibleFrameId).toBe(receipt?.frameId);

    // Evict and re-fetch cleanly (zero transport failures -> totalRetryAttempts MUST stay 0 while totalRefetchesAfterEviction > 0!)
    expect(controller.evictPage(10, 0)).toBe(true);
    controller.prepareBeforeWorldSync();
    await driver.stepAsync(view, 8);
    await new Promise((r) => setTimeout(r, 30));
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(undefined, 8);
    const tel = driver.getTelemetry();
    expect(tel.totalTransferFailures).toBe(0);
    expect(tel.totalRetryAttempts).toBe(0);
    expect(tel.totalRefetchesAfterEviction).toBeGreaterThanOrEqual(1);

    // Stationary convergence check: 6 further stationary steps issue 0 fetches and 0 evictions!
    const fetchesBeforeStill = tel.totalFetchRequestsStarted;
    const evictsBeforeStill = tel.totalEvictions;
    for (let k = 0; k < 6; k++) {
      await driver.stepAsync(view, 9 + k);
      controller.prepareBeforeWorldSync();
      controller.notifyFrameSubmitted(undefined, 9 + k);
    }
    const telAfterStill = driver.getTelemetry();
    expect(telAfterStill.totalFetchRequestsStarted).toBe(fetchesBeforeStill);
    expect(telAfterStill.totalEvictions).toBe(evictsBeforeStill);
    driver.dispose();
  });
});
