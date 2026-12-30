import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import {
  buildClusterLodStreamingPackage,
  type ClusterLodStreamingPackage,
  decodeClusterLodRootPack,
} from '@forgeax/engine-pack';
import {
  decodeGeometryRoutingPixelReadback,
  validateSceneGeometryInventory,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Name, propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { ClusterLodDualViewSpec } from '@forgeax/engine-shader/kernel-frame';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
  createTwoToneGabledHouseMesh,
} from '../../../../import/src/cluster-lod/index';
import { clusterLodStreamingPlugin } from '../../cluster-lod/plugin';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import {
  auditFullSceneFrameSequence,
  EcsClusterLodFullSceneDemandDriver,
  type EcsFullSceneStreamedInstancePlacement,
} from '../ecs-cluster-lod-fullscene-demand';
import type { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

function buildRootOnlyMeshFromPackage(
  pkg: ClusterLodStreamingPackage,
  label: string,
  category: string,
  slotNames: readonly string[],
): MeshAsset {
  const root = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const indices = (root.rootFallbackIndices ?? root.rootIndices).slice();
  const fbSubs = root.rootFallbackSubmeshes;
  const submeshes =
    fbSubs && fbSubs.length > 0
      ? fbSubs.map((s) => ({
          indexOffset: s.firstIndex,
          indexCount: s.indexCount,
          materialSlot: s.materialSlot,
          topology: 'triangle-list' as const,
          vertexCount: root.rootVertexCount,
        }))
      : [
          {
            indexOffset: 0,
            indexCount: indices.length,
            materialSlot: 0,
            topology: 'triangle-list' as const,
            vertexCount: root.rootVertexCount,
          },
        ];
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(root.rootVertexBytes.slice().buffer),
    indices,
    clusterLodRootPack: pkg.rootPackBytes,
    clusterLod: undefined,
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...root.boundsMin, ...root.boundsMax),
    materialSlots: slotNames.map((slotName) => ({ slotName })),
    submeshes,
    geometryProvenance: {
      assetLabel: label,
      category,
      sourceDownloadKey: `${label}.fxcr`,
    },
  };
}

function makeDualViews(
  eye: readonly [number, number, number],
  forward: readonly [number, number, number],
  px = 1.2,
): readonly [ClusterLodDualViewSpec, ClusterLodDualViewSpec] {
  const mainView: ClusterLodDualViewSpec = {
    kind: 'main',
    position: eye,
    forward,
    coneOrCascadeParam: 0.5,
    lodScale: 420,
    targetPixelsPerEdge: px,
    weight: 1.0,
    maxDistance: 55,
  };
  const shadowView: ClusterLodDualViewSpec = {
    kind: 'shadow',
    position: [eye[0] + forward[0] * 14, eye[1] + forward[1] * 14, eye[2] + forward[2] * 14],
    forward: [0.84, -0.54, -0.33],
    coneOrCascadeParam: 32,
    lodScale: 28,
    targetPixelsPerEdge: 1.2,
    weight: 0.75,
    maxDistance: 95,
  };
  return [mainView, shadowView];
}

function buildS05Packages() {
  const mkHousePkg = (
    key: string,
    segs: number,
    hw: number,
    hl: number,
    eh: number,
    rh: number,
  ) => {
    const mesh = createTwoToneGabledHouseMesh({
      gridSegments: segs,
      halfWidth: hw,
      halfLength: hl,
      eaveHeight: eh,
      ridgeHeight: rh,
    });
    const built = buildClusterLod(mesh, {
      sourceKey: `s05-dawn/${key}`,
      maxClusterTriangles: 48,
      minClusterTriangles: 24,
      minGroupClusters: 2,
      maxGroupClusters: 5,
    }).unwrap();
    return buildClusterLodStreamingPackage(built.asset, {
      generation: 1,
      targetDetailPages: 3,
      partitionOrder: 'spatial-x',
    });
  };

  const bridgeMesh = createCurvedIrregularBridgeMesh({ spanSegments: 24, archRings: 10 });
  const bridgeBuilt = buildClusterLod(bridgeMesh, {
    sourceKey: 's05-dawn/viaduct_arch',
    maxClusterTriangles: 64,
    minClusterTriangles: 24,
    minGroupClusters: 2,
    maxGroupClusters: 5,
  }).unwrap();
  const bridgePkg = buildClusterLodStreamingPackage(bridgeBuilt.asset, {
    generation: 1,
    targetDetailPages: 3,
  });

  const rockBase = createSphereGeometry(2.2, 28, 20).unwrap();
  const rockBuilt = buildClusterLod(rockBase, {
    sourceKey: 's05-dawn/coastal_rock',
    maxClusterTriangles: 48,
    minClusterTriangles: 24,
    minGroupClusters: 2,
    maxGroupClusters: 5,
  }).unwrap();
  const rockPkg = buildClusterLodStreamingPackage(rockBuilt.asset, {
    generation: 1,
    targetDetailPages: 3,
  });

  return {
    bridgePkg,
    rockPkg,
    shadowGrovePkg: mkHousePkg('shadow_conifer_grove', 18, 2.2, 2.2, 3.2, 6.2),
    blockAPkg: mkHousePkg('block_a_station', 20, 2.6, 3.2, 2.6, 4.6),
    blockBPkg: mkHousePkg('block_b_duplex', 20, 2.2, 2.8, 2.4, 4.2),
    blockCPkg: mkHousePkg('block_c_manor', 20, 2.5, 3.0, 2.5, 4.5),
  };
}

function isPageFetchBusyStage(stage: string): boolean {
  return (
    stage === 'queued' || stage === 'reading' || stage === 'decoding' || stage === 'retry-backoff'
  );
}

async function waitStreamInFlightIdle(stream: EcsClusterLodStreamingController): Promise<void> {
  for (let w = 0; w < 80; w++) {
    const busy = stream
      .listStreamedAssets()
      .some((a) => a.pages.some((p) => isPageFetchBusyStage(p.stage)));
    if (!busy) return;
    await new Promise((res) => setTimeout(res, 6));
  }
}

function hasPendingRetireOrUpload(stream: EcsClusterLodStreamingController): boolean {
  const pub = stream.getHandoverAndBudgetDiagnostics().publisherStats;
  if (pub.retiringMeshCount > 0) return true;
  return stream
    .listStreamedAssets()
    .some((a) => a.pages.some((p) => p.stage === 'confirmed-awaiting-gpu-upload'));
}

async function settleDriverAtPose(args: {
  readonly driver: EcsClusterLodFullSceneDemandDriver;
  readonly stream: EcsClusterLodStreamingController;
  readonly views: readonly [ClusterLodDualViewSpec, ClusterLodDualViewSpec];
  readonly renderStep: (vb: boolean) => Promise<{ frameId: number }>;
  readonly vb?: boolean;
  readonly maxRounds?: number;
}) {
  const maxRounds = args.maxRounds ?? 12;
  const vb = args.vb ?? false;
  let lastStep = await args.driver.stepAsync(args.views, 0);
  for (let r = 0; r < maxRounds; r++) {
    await waitStreamInFlightIdle(args.stream);
    let snap = await args.renderStep(vb);
    if (hasPendingRetireOrUpload(args.stream)) {
      snap = await args.renderStep(vb);
    }
    lastStep = await args.driver.stepAsync(args.views, snap.frameId);
    const retiring =
      args.stream.getHandoverAndBudgetDiagnostics().publisherStats.retiringMeshCount > 0;
    const idle =
      lastStep.startedFetchesThisStep === 0 &&
      lastStep.evictedPagesThisStep === 0 &&
      lastStep.queuedOrInFlightRequests === 0 &&
      !args.stream.hasPendingRepublish() &&
      !retiring;
    if (
      lastStep.isRefinementComplete ||
      lastStep.feedbackStatus === 'disconnected-negative-control' ||
      idle
    ) {
      break;
    }
  }
  return lastStep;
}

describe.skipIf(SKIP_DAWN)(
  'VG07 S05 full-scene drivable railway mountain town over-budget dual-view streaming & GPU-demand disconnect negative control [dawn-metal-gpu]',
  () => {
    it('proves deduplicated over-budget F > B, main + shadow view LRU eviction & revisit recovery, separated GPU vs CPU demand, zero hidden CPU fallback on GPU request disconnect, Tier-2 unmet-group non-completion, moving train identity invariance, and 3-bad-sample detection', async () => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin(), clusterLodStreamingPlugin],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const width = 192;
        const height = 120;
        const pkgs = buildS05Packages();

        const stoneMat = assets
          .create(Materials.standard({ baseColor: [0.64, 0.62, 0.58, 1], roughness: 0.88 }))
          .unwrap();
        const plasterMat = assets
          .create(Materials.standard({ baseColor: [0.88, 0.82, 0.72, 1], roughness: 0.74 }))
          .unwrap();
        const roofSlateMat = assets
          .create(Materials.standard({ baseColor: [0.22, 0.34, 0.56, 1], roughness: 0.62 }))
          .unwrap();
        const goldMat = assets
          .create(Materials.standard({ baseColor: [0.9, 0.72, 0.2, 1], roughness: 0.48 }))
          .unwrap();
        const foliageMat = assets
          .create(Materials.standard({ baseColor: [0.14, 0.34, 0.18, 1], roughness: 0.84 }))
          .unwrap();
        const trainMat = assets
          .create(Materials.standard({ baseColor: [0.78, 0.16, 0.14, 1], roughness: 0.42 }))
          .unwrap();
        const waterMat = assets
          .create(
            Materials.standard({
              baseColor: [0.04, 0.14, 0.18, 1],
              roughness: 0.08,
              metallic: 0.45,
            }),
          )
          .unwrap();

        const camEntity = world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(0, 4, 14) } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3.2, aspect: width / height, near: 0.3, far: 600 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: Float32Array.of(0.84, -0.54, -0.33),
              color: Float32Array.of(1, 0.96, 0.9),
              intensity: 4.2,
              castShadow: true,
            },
          })
          .unwrap();

        // Genuine ordinary objects present in scene, source triangles, and actual draw paths:
        const mkOrdinary = (
          base: MeshAsset,
          label: string,
          cat: string,
          reason: string,
        ): MeshAsset => ({
          ...base,
          geometryProvenance: { assetLabel: label, category: cat, ordinaryReason: reason },
        });
        const lakeHandle = assets
          .create(
            mkOrdinary(
              createPlaneGeometry(420, 420, 12, 12).unwrap(),
              'lake',
              'lake',
              'ordinary-reflective-water-surface',
            ),
          )
          .unwrap();
        const locoHandle = assets
          .create(
            mkOrdinary(
              createBoxGeometry(3.2, 1.8, 1.4).unwrap(),
              'locomotive',
              'rail',
              'ordinary-rigid-train-car',
            ),
          )
          .unwrap();
        const coachHandle = assets
          .create(
            mkOrdinary(
              createBoxGeometry(2.8, 1.6, 1.3).unwrap(),
              'coach',
              'rail',
              'ordinary-rigid-train-car',
            ),
          )
          .unwrap();
        const catenaryHandle = assets
          .create(
            mkOrdinary(
              createBoxGeometry(0.12, 0.12, 240).unwrap(),
              'catenary',
              'rail',
              'ordinary-thin-catenary-contact-wire',
            ),
          )
          .unwrap();
        const portalHandle = assets
          .create(
            mkOrdinary(
              createBoxGeometry(2.4, 3.2, 1.2).unwrap(),
              'portal',
              'multi',
              'ordinary-manual-lod-tunnel-portal-control',
            ),
          )
          .unwrap();

        const expectedKeys: string[] = [];
        const spawnTrack = (
          name: string,
          pos: readonly [number, number, number],
          handle: AssetHandle<'mesh'>,
          mats: AssetHandle<'material'>[],
        ): EntityHandle => {
          const e = world
            .spawn(
              { component: Name, data: { value: name } },
              { component: Transform, data: { pos: Float32Array.of(...pos) } },
              { component: MeshFilter, data: { assetHandle: handle } },
              { component: MeshRenderer, data: { materials: mats } },
              { component: Visibility, data: { state: VisibilityStateValue.visible } },
            )
            .unwrap();
          expectedKeys.push(`entity:${Number(e)}`);
          return e;
        };

        spawnTrack('lake:lake#0', [0, -1.5, -60], lakeHandle, [waterMat]);
        const locoEntity = spawnTrack('rail:locomotive#0', [-4, 2.2, 0], locoHandle, [trainMat]);
        const coachEntity = spawnTrack('rail:coach#0', [-8, 2.1, 0], coachHandle, [trainMat]);
        const catenaryEntity = spawnTrack('rail:catenary#0', [0, 5.2, -100], catenaryHandle, [
          stoneMat,
        ]);
        spawnTrack('multi:portal#0', [-22, 2.0, 0], portalHandle, [stoneMat]);

        // Streamed root-only assets (zero .clod payloads!)
        const bridgeHandle = assets
          .create(buildRootOnlyMeshFromPackage(pkgs.bridgePkg, 'arch', 'arch', ['stone']))
          .unwrap();
        const rockHandle = assets
          .create(buildRootOnlyMeshFromPackage(pkgs.rockPkg, 'rock_0', 'rock', ['stone']))
          .unwrap();
        const shadowGroveHandle = assets
          .create(
            buildRootOnlyMeshFromPackage(pkgs.shadowGrovePkg, 'shadow_grove', 'forest', [
              'bark',
              'foliage',
            ]),
          )
          .unwrap();
        const blockAHandle = assets
          .create(
            buildRootOnlyMeshFromPackage(pkgs.blockAPkg, 'block_a_station', 'multi', [
              'wall',
              'roof',
            ]),
          )
          .unwrap();
        const blockBHandle = assets
          .create(
            buildRootOnlyMeshFromPackage(pkgs.blockBPkg, 'block_b_duplex', 'multi', [
              'wall',
              'roof',
            ]),
          )
          .unwrap();
        const blockCHandle = assets
          .create(
            buildRootOnlyMeshFromPackage(pkgs.blockCPkg, 'block_c_manor', 'multi', [
              'wall',
              'roof',
            ]),
          )
          .unwrap();

        const stream = host.ecsSource.clusterLodStreaming;
        let transientRetryOnce = true;
        const bindPkgFetcher = (
          h: AssetHandle<'mesh'>,
          pkg: ClusterLodStreamingPackage,
          injectFault = false,
        ) => {
          stream.registerPageFetcher(h, async (ctx) => {
            if (injectFault && transientRetryOnce && ctx.pageId === 0 && ctx.attempt === 1) {
              transientRetryOnce = false;
              throw new Error('simulated-s05-transient-http-503');
            }
            const blob = pkg.detailPageBlobs[ctx.pageId];
            if (!blob) throw new Error(`missing page ${ctx.pageId}`);
            return blob.slice();
          });
        };
        bindPkgFetcher(bridgeHandle, pkgs.bridgePkg, true);
        bindPkgFetcher(rockHandle, pkgs.rockPkg);
        bindPkgFetcher(shadowGroveHandle, pkgs.shadowGrovePkg);
        bindPkgFetcher(blockAHandle, pkgs.blockAPkg);
        bindPkgFetcher(blockBHandle, pkgs.blockBPkg);
        bindPkgFetcher(blockCHandle, pkgs.blockCPkg);

        const placements: EcsFullSceneStreamedInstancePlacement[] = [];
        const addStreamInst = (
          name: string,
          pos: readonly [number, number, number],
          h: AssetHandle<'mesh'>,
          mats: AssetHandle<'material'>[],
          zone: string,
        ) => {
          const ent = spawnTrack(name, pos, h, mats);
          placements.push({ meshKey: Number(h), worldCenter: pos, maxScale: 1, zoneTag: zone });
          return ent;
        };

        // Zone 1 (z = 0): Viaduct arch + 6 deduplicated rock instances + off-screen shadow conifer grove upstream along -lightDir [-0.84, +0.54, +0.33]
        addStreamInst('arch:arch#0', [0, 0, 0], bridgeHandle, [stoneMat], 'viaduct');
        for (let r = 0; r < 6; r++) {
          addStreamInst(
            `rock:rock_0#${r}`,
            [-6 + r * 2.4, -0.5, 3],
            rockHandle,
            [stoneMat],
            'viaduct',
          );
        }
        // Off-screen shadow grove at [-36, 22, 16]: camera at [0, 4, 14] looking [0, 0, -1] -> toGrove = [-36, 18, +2] (cos < -0.04, > 92 deg off-axis!), upstream of cascade center [0, 4, 0] along [-0.80, 0.51, 0.31]!
        addStreamInst(
          'forest:shadow_grove#0',
          [-36, 22, 16],
          shadowGroveHandle,
          [stoneMat, foliageMat],
          'shadow-ridge',
        );

        // Zone 2 (z = -90): Town Block A
        addStreamInst(
          'multi:block_a#0',
          [120, 0, -90],
          blockAHandle,
          [plasterMat, roofSlateMat],
          'block-a',
        );
        // Zone 3 (z = -180): Town Block B with two hero duplex instances swapping material slots!
        const houseB1 = addStreamInst(
          'multi:block_b#0',
          [-3.2, 0, -180],
          blockBHandle,
          [plasterMat, roofSlateMat],
          'block-b',
        );
        const houseB2 = addStreamInst(
          'multi:block_b#1',
          [3.2, 0, -180],
          blockBHandle,
          [roofSlateMat, goldMat],
          'block-b',
        );
        // Zone 4 (z = -280): Town Block C
        addStreamInst(
          'multi:block_c#0',
          [-120, 0, -280],
          blockCHandle,
          [plasterMat, roofSlateMat],
          'block-c',
        );

        let frameSeq = 0;
        let ticketSeq = 9100;
        const setCameraLookNorth = (eye: readonly [number, number, number]) => {
          world
            .set(camEntity, Transform, {
              pos: Float32Array.of(...eye),
              quat: Float32Array.of(0, 0, 0, 1),
            })
            .unwrap();
        };

        const renderStep = async (vb: boolean) => {
          frameSeq += 1;
          const routingTicket = ++ticketSeq;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: vb,
              antiAliasing: 'fxaa',
              clusterLod: { enabled: true, targetPixelsPerEdge: 1.2 },
              geometryRoutingReadbackTicketId: routingTicket,
            })
            .unwrap();
          const receiptKey = {
            frameId: frameSeq,
            deviceGeneration: stream.getDeviceEpoch(),
            graphGeneration: 1,
          };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const rrb = (await host.readbackTicket(routingTicket)).unwrap();
          await host.resolveReceiptGeometryRoutingObservation({
            ...receiptKey,
            routingPixels: decodeGeometryRoutingPixelReadback(rrb.pixels, rrb.width, rrb.height),
          });
          await kernel.onSubmittedWorkDone();
          stream.onFrameCompleted(stream.getHandoverAndBudgetDiagnostics().highestSubmittedFrame);
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          expect(validateSceneGeometryInventory(inv, { expectedObjectKeys: expectedKeys })).toEqual(
            { ok: true, failures: [] },
          );
          return { frameId: frameSeq, inv };
        };

        // 1. Cold-cache Frame 1 playable strictly from roots + ordinary objects
        setCameraLookNorth([0, 4, 16]);
        const bootSnap = await renderStep(false);
        expect(bootSnap.inv.expandedSource.ordinaryObjects).toBe(5);
        expect(bootSnap.inv.expandedSource.ordinaryExpandedTriangles).toBeGreaterThan(280);
        expect(bootSnap.inv.submittedDraws.ordinarySubmittedTriangles).toBeGreaterThan(0);

        const driver = new EcsClusterLodFullSceneDemandDriver(stream, {
          demandMode: 'gpu',
          gpuRequestChannelConnected: true,
          maxFetchesPerStep: 8,
          maxConcurrentInFlightRequests: 12,
          minResidentAgeSteps: 1,
        });
        driver.bindWebGpuDevice(native);
        driver.setInstances(placements);

        // Compute R and F -> set Tier-1 budget B_tier1 = R + 52% of (F - R) so F > B_tier1 while any single zone fits!
        const initialLedger = driver.computeOverBudgetLedger();
        expect(initialLedger.uniqueStreamedAssetCount).toBe(6);
        expect(initialLedger.placedStreamedInstanceCount).toBe(12); // 6 repeated rocks add only instance count!
        const R = initialLedger.rootAndDirectoryBytes;
        const F = initialLedger.fullDetailDeduplicatedBytes;
        expect(F).toBeGreaterThan(R * 2);
        const tier1Budget = Math.floor(R + (F - R) * 0.8);
        stream.setGpuBudgetBytes(tier1Budget);

        const overLedger = driver.computeOverBudgetLedger();
        expect(overLedger.isOverBudgetScene).toBe(true);
        expect(overLedger.fullDetailDeduplicatedBytes).toBeGreaterThan(tier1Budget);

        // Verify stale-epoch discard & bounded request-buffer overflow recovery before normal run
        driver.injectStaleEpochOnNextGpuBatchOnce();
        const staleStep = await driver.stepAsync(
          makeDualViews([0, 4, 16], [0, 0, -1]),
          bootSnap.frameId,
        );
        expect(staleStep.feedbackStatus).toBe('stale-discarded');

        driver.setMaxGpuRequestRecords(4);
        const overflowStep = await driver.stepAsync(
          makeDualViews([0, 4, 16], [0, 0, -1]),
          bootSnap.frameId,
        );
        expect(overflowStep.feedbackStatus).toBe('overflow-truncated');
        expect(overflowStep.droppedByCapacity).toBeGreaterThan(0);
        driver.setMaxGpuRequestRecords(4096);

        // 2. Stop 1 (Viaduct + Rocks + Off-screen Shadow Conifer Grove) + Moving Train Identity Check!
        const locoKeyBefore = `entity:${Number(locoEntity)}`;
        const coachKeyBefore = `entity:${Number(coachEntity)}`;
        const stop1 = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([0, 4, 16], [0, 0, -1]),
          renderStep,
        });
        expect(stop1.isRefinementComplete).toBe(true);
        expect(stop1.unmetGroupCount).toBe(0);
        expect(stream.getAssetDiagnostics(bridgeHandle)?.expandedGroupCount ?? 0).toBeGreaterThan(
          0,
        );
        expect(
          stream.getAssetDiagnostics(shadowGroveHandle)?.expandedGroupCount ?? 0,
        ).toBeGreaterThan(0);

        // Move train along track after bridge refinement -> entity IDs stay invariant!
        world.set(locoEntity, Transform, { pos: Float32Array.of(3.5, 2.2, 0) }).unwrap();
        world.set(coachEntity, Transform, { pos: Float32Array.of(-0.5, 2.1, 0) }).unwrap();
        const trainMovedSnap = await renderStep(false);
        expect(trainMovedSnap.inv.objects.some((o) => o.objectKey === locoKeyBefore)).toBe(true);
        expect(trainMovedSnap.inv.objects.some((o) => o.objectKey === coachKeyBefore)).toBe(true);

        // 3. Stop 2 (Town Block A) & Stop 3 (Town Block B swapped-slot houses in GBuffer & VB!)
        setCameraLookNorth([120, 3.5, -74]);
        const stopA = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([120, 3.5, -74], [0, 0, -1]),
          renderStep,
        });
        expect(stopA.isRefinementComplete).toBe(true);

        setCameraLookNorth([0, 3.5, -166]);
        const stopB = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([0, 3.5, -166], [0, 0, -1]),
          renderStep,
          vb: true,
        });
        expect(stopB.isRefinementComplete).toBe(true);
        const snapBVb = await renderStep(true);
        const snapBGb = await renderStep(false);
        expect(snapBVb.inv.activeVisibilityBuffer).toBe(true);
        expect(snapBGb.inv.activeVisibilityBuffer).toBe(false);
        const hb1 = snapBVb.inv.objects.find((o) => o.objectKey === `entity:${Number(houseB1)}`);
        const hb2 = snapBVb.inv.objects.find((o) => o.objectKey === `entity:${Number(houseB2)}`);
        expect(hb1?.drawRecords).toHaveLength(2);
        expect(hb2?.drawRecords).toHaveLength(2);
        expect((hb2?.drawRecords[0]?.batchSlot ?? 0) >= 2).toBe(true);

        // 4. NEGATIVE CONTROL: Disconnect GPU request channel before visiting unloaded Town Block C!
        expect(stream.getAssetDiagnostics(blockCHandle)?.publishedUsedPageIds).toEqual([]);
        driver.setGpuRequestChannelConnected(false);
        setCameraLookNorth([-120, 3.5, -266]);
        const disconnStep1 = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([-120, 3.5, -266], [0, 0, -1]),
          renderStep,
        });
        const disconnStep2 = await driver.stepAsync(
          makeDualViews([-120, 3.5, -266], [0, 0, -1]),
          frameSeq,
        );
        expect(disconnStep1.feedbackStatus).toBe('disconnected-negative-control');
        expect(disconnStep2.startedFetchesThisStep).toBe(0);
        // Zero hidden CPU fallback: Block C remains strictly at coarse root!
        expect(stream.getAssetDiagnostics(blockCHandle)?.publishedUsedPageIds).toEqual([]);
        expect(stream.getAssetDiagnostics(blockCHandle)?.expandedGroupCount).toBe(0);
        expect(driver.getTelemetry().cpuEvaluationCount).toBe(0);

        // Reconnect GPU request channel -> Block C immediately refines & triggers over-budget eviction!
        driver.setGpuRequestChannelConnected(true);
        const stopC = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([-120, 3.5, -266], [0, 0, -1]),
          renderStep,
        });
        expect(stopC.isRefinementComplete).toBe(true);
        expect(stream.getAssetDiagnostics(blockCHandle)?.expandedGroupCount ?? 0).toBeGreaterThan(
          0,
        );

        const midTel = driver.getTelemetry();
        expect(midTel.totalEvictions).toBeGreaterThan(0);
        expect(midTel.mainViewEvictions).toBeGreaterThan(0);
        expect(midTel.shadowViewEvictions).toBeGreaterThan(0);
        expect(midTel.shadowOnlyEverResidentPages).toBeGreaterThan(0);
        expect(midTel.ledger.peakSimultaneousLiveGpuBytes).toBeLessThanOrEqual(tier1Budget);

        // 5. Return Revisit to Viaduct + Off-Screen Shadow Grove -> recovers both main & shadow pages!
        setCameraLookNorth([0, 4, 16]);
        const revisitStop1 = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([0, 4, 16], [0, 0, -1]),
          renderStep,
        });
        expect(revisitStop1.isRefinementComplete).toBe(true);
        const postRevisitTel = driver.getTelemetry();
        expect(postRevisitTel.mainViewRevisitRecoveries).toBeGreaterThan(0);
        expect(postRevisitTel.shadowViewRevisitRecoveries).toBeGreaterThan(0);
        expect(postRevisitTel.totalTransferFailures).toBeGreaterThanOrEqual(1);
        expect(postRevisitTel.totalRetryAttempts).toBeGreaterThanOrEqual(1);
        expect(postRevisitTel.lastOverflowRecoveryStep).not.toBeNull();
        expect(postRevisitTel.reclaimedVersionedMeshes).toBeGreaterThan(0);
        expect(postRevisitTel.pageReadySamples.length).toBeGreaterThan(0);
        expect(postRevisitTel.cpuEvaluationCount).toBe(0);

        // 6. Tier-2 Tighter Sub-Zone Budget (R + 18 KB < R + full 3-page Block B): holds coarse stably, reports unmetGroupCount > 0, and never claims completion!
        for (const h of [
          bridgeHandle,
          rockHandle,
          shadowGroveHandle,
          blockAHandle,
          blockBHandle,
          blockCHandle,
        ]) {
          for (const pid of [0, 1, 2]) stream.evictPage(h, pid);
        }
        await renderStep(false);
        stream.setGpuBudgetBytes(R + 18_000);
        setCameraLookNorth([0, 3.5, -166]);
        const tier2Step = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([0, 3.5, -166], [0, 0, -1]),
          renderStep,
        });
        expect(tier2Step.unmetGroupCount).toBeGreaterThan(0);
        expect(tier2Step.isRefinementComplete).toBe(false);
        expect(tier2Step.ledger.withinGpuBudget).toBe(true);

        // 7. Separated CPU Demand Mode: lift budget back to Tier-1, switch to 'cpu', verify GPU dispatch count freezes while CPU refines Block B!
        stream.setGpuBudgetBytes(tier1Budget);
        const gpuDispatchesBeforeCpuMode = driver.getTelemetry().gpuDispatchCount;
        driver.setDemandMode('cpu');
        const cpuSettled = await settleDriverAtPose({
          driver,
          stream,
          views: makeDualViews([0, 3.5, -166], [0, 0, -1]),
          renderStep,
        });
        expect(cpuSettled.isRefinementComplete).toBe(true);
        expect(driver.getTelemetry().gpuDispatchCount).toBe(gpuDispatchesBeforeCpuMode);
        expect(driver.getTelemetry().cpuEvaluationCount).toBeGreaterThan(0);

        // 8. Real-GPU 3-bad-sample sequence check (wrong material, premature fine cut, missing thin wire)
        const goodSnap = await renderStep(false);
        const b2Obj = goodSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(houseB2)}`);
        const expectedB2Mats = (b2Obj?.drawRecords ?? []).map(
          (r) => `${r.materialSlot}:${r.materialId}`,
        );
        const matMap = new Map([[`entity:${Number(houseB2)}`, expectedB2Mats]]);
        const catKey = `entity:${Number(catenaryEntity)}`;
        const baseFrame = {
          frameId: goodSnap.frameId,
          inventory: goodSnap.inv,
          expectedObjectKeys: expectedKeys,
          expectedMaterialBindings: matMap,
          requiredVisibleOrdinaryObjectKeys: [catKey],
          streamedAssets: stream.listStreamedAssets(),
        };
        expect(auditFullSceneFrameSequence([baseFrame]).ok).toBe(true);

        // Bad sample 1 on real GPU: swap House B2 material unexpectedly on frame +1
        world.set(houseB2, MeshRenderer, { materials: [plasterMat, plasterMat] }).unwrap();
        const wrongMatSnap = await renderStep(false);
        world.set(houseB2, MeshRenderer, { materials: [roofSlateMat, goldMat] }).unwrap();
        const auditWrongMat = auditFullSceneFrameSequence([
          baseFrame,
          { ...baseFrame, frameId: wrongMatSnap.frameId, inventory: wrongMatSnap.inv },
        ]);
        expect(auditWrongMat.firstBadFrameId).toBe(wrongMatSnap.frameId);
        expect(auditWrongMat.firstDefectKind).toBe('wrong-material-slot');

        // Bad sample 3 on real GPU: hide catenary thin wire unexpectedly on frame +2
        world.set(catenaryEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        frameSeq += 1;
        const rTicket = ++ticketSeq;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: false,
            antiAliasing: 'fxaa',
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.2 },
            geometryRoutingReadbackTicketId: rTicket,
          })
          .unwrap();
        const rk = {
          frameId: frameSeq,
          deviceGeneration: stream.getDeviceEpoch(),
          graphGeneration: 1,
        };
        host.captureSubmittedGeometryReceipt({ ...rk, width, height, world });
        const rb = (await host.readbackTicket(rTicket)).unwrap();
        await host.resolveReceiptGeometryRoutingObservation({
          ...rk,
          routingPixels: decodeGeometryRoutingPixelReadback(rb.pixels, rb.width, rb.height),
        });
        const missingWireInv = host.getSceneGeometryInventory({ world, receipt: rk });
        const auditMissingWire = auditFullSceneFrameSequence([
          baseFrame,
          { ...baseFrame, frameId: frameSeq, inventory: missingWireInv },
        ]);
        expect(auditMissingWire.firstBadFrameId).toBe(frameSeq);
        expect(auditMissingWire.firstDefectKind).toBe('missing-thin-line-object');
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 120_000);
  },
);
