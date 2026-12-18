import { World } from '@forgeax/engine-ecs';
import { getWorldNativeSlabs } from '@forgeax/engine-ecs/externalization';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import type {
  KernelSceneSource,
  KernelStandardRenderObjectInput,
  SceneDeltaWriter,
  SceneInstancedBatchInput,
  UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-render-kernel';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { MaterialRevisionCache } from '../bridge/asset-bridge.js';
import { EcsSceneBridge } from '../bridge/ecs-scene-bridge.js';
import { createBuiltinCloudFeatureSyncer } from '../cloud/syncer/cloud-sync.js';
import { Instances, MeshFilter, MeshRenderer } from '../components/index.js';
import { Materials } from '../index.js';
import { createBuiltinWaterFeatureSyncer } from '../water/kernel-water.js';
import { testAssets } from './helpers/runtime-assets.js';

describe('Stage 4 EcsSceneBridge and opt-in FeatureSyncer architecture', () => {
  it('propagates hierarchy via universal SceneSlabSet and flushes only dirty bound entities', () => {
    const bridge = new EcsSceneBridge<{ hasWater: boolean; hasCloud: boolean }>();
    bridge.upsertEntity({ entityId: 1, meshHandle: 10, materialHandles: [100] });
    bridge.upsertEntity({
      entityId: 2,
      meshHandle: 11,
      materialHandles: [100, 101],
      parentEntityId: 1,
    });
    bridge.setLocalTrs(1, 5, 10, 15, 0, 0, 0, 1, 2, 2, 2);
    bridge.setLocalTrs(2, 1, 2, 3);

    const flushedIds: number[] = [];
    const flushedX: number[] = [];
    const stats1 = bridge.syncFrame(
      { hasWater: false, hasCloud: false },
      {
        setTransforms(ids, mats, count) {
          for (let i = 0; i < count; i += 1) {
            flushedIds.push(ids[i] ?? 0);
            flushedX.push(mats[i * 16 + 12] ?? 0);
          }
        },
      },
      0.016,
      0.016,
    );
    expect(stats1.liveEntities).toBe(2);
    expect(stats1.propagatedTransforms).toBe(2);
    expect(stats1.flushedTransforms).toBe(2);
    // Entity 1 at x=5, Entity 2 at 5 + 2*1 = 7.
    expect(flushedX).toEqual([5, 7]);

    // Steady frame with no mutations performs 0 propagation and 0 transform flushes.
    const stats2 = bridge.syncFrame(
      { hasWater: false, hasCloud: false },
      { setTransforms() {} },
      0.032,
      0.016,
    );
    expect(stats2.propagatedTransforms).toBe(0);
    expect(stats2.flushedTransforms).toBe(0);
  });

  it('maintains O(K) reverse asset index and zero-allocation live custom material slots', () => {
    const bridge = new EcsSceneBridge();
    bridge.upsertEntity({ entityId: 10, meshHandle: 500, materialHandles: [900] });
    bridge.upsertEntity({ entityId: 11, meshHandle: 501, materialHandles: [900, 901] });
    bridge.upsertEntity({ entityId: 12, meshHandle: 500, materialHandles: [902] });

    const meshHits = new Set<number>();
    bridge.collectEntitiesUsingMesh(500, meshHits);
    expect([...meshHits].sort()).toEqual([10, 12]);

    const matHits = new Set<number>();
    bridge.collectEntitiesUsingMaterial(900, matHits);
    expect([...matHits].sort()).toEqual([10, 11]);

    // Update entity 11's material -> reverse index updates cleanly.
    bridge.upsertEntity({ entityId: 11, meshHandle: 501, materialHandles: [902] });
    matHits.clear();
    bridge.collectEntitiesUsingMaterial(900, matHits);
    expect([...matHits]).toEqual([10]);

    // Live custom material slots: time-only skipped completely; dynamic reuses scratch Float32Array.
    bridge.registerLiveMaterial(900, 4, true); // timeOnly -> 0 CPU repack
    bridge.registerLiveMaterial(901, 4, false);
    const seenBuffers = new Set<Float32Array>();
    let rev = 1;
    const u1 = bridge.syncLiveMaterials(
      () => rev,
      (_h, dst) => {
        dst[0] = rev;
        return true;
      },
      (_h, data) => {
        seenBuffers.add(data);
      },
    );
    expect(u1).toBe(1);
    // Unchanged revision -> 0 uploads.
    expect(
      bridge.syncLiveMaterials(
        () => rev,
        () => true,
        () => {},
      ),
    ).toBe(0);
    // Next revision reuses the EXACT same pre-allocated Float32Array scratch buffer!
    rev = 2;
    bridge.syncLiveMaterials(
      () => rev,
      (_h, dst) => {
        dst[0] = rev;
        return true;
      },
      (_h, data) => {
        seenBuffers.add(data);
      },
    );
    expect(seenBuffers.size).toBe(1);
  });

  it('skips built-in opt-in Water and Cloud FeatureSyncers with 0 calls when world lacks components', () => {
    const bridge = new EcsSceneBridge<{ waterCount: number; cloudCount: number }>();
    let waterCalls = 0;
    let cloudCalls = 0;

    bridge
      .registerFeature(
        createBuiltinWaterFeatureSyncer(
          (w) => w.waterCount > 0,
          () => {
            waterCalls += 1;
          },
        ),
      )
      .registerFeature(
        createBuiltinCloudFeatureSyncer(
          (w) => w.cloudCount > 0,
          () => {
            cloudCalls += 1;
          },
        ),
      );

    // Indoor / city world with neither water nor cloud -> 0 sync calls!
    const s1 = bridge.syncFrame(
      { waterCount: 0, cloudCount: 0 },
      { setTransforms() {} },
      0.016,
      0.016,
    );
    expect(s1.activeFeatureSyncers).toBe(0);
    expect(waterCalls).toBe(0);
    expect(cloudCalls).toBe(0);

    // Coastal world with water enabled -> only water runs!
    const s2 = bridge.syncFrame(
      { waterCount: 2, cloudCount: 0 },
      { setTransforms() {} },
      0.032,
      0.016,
    );
    expect(s2.activeFeatureSyncers).toBe(1);
    expect(waterCalls).toBe(1);
    expect(cloudCalls).toBe(0);
  });

  it('eliminates steady-frame AssetRegistry.snapshot().read() deep clones via MaterialRevisionCache', () => {
    const cache = new MaterialRevisionCache();
    let currentRev = 1;
    let snapshotCalls = 0;
    let deepReadCalls = 0;

    const fakeWorld = {
      assets: {
        revision: () => ({ ok: true as const, value: currentRev }),
        snapshot: () => {
          snapshotCalls += 1;
          return {
            ok: true as const,
            value: {
              read: () => {
                deepReadCalls += 1;
                return {
                  ok: true as const,
                  value: {
                    kind: 'material',
                    passes: [{ name: 'Forward', program: { module: 'forgeax::standard-pbr' } }],
                    values: { roughness: currentRev === 1 ? 0.4 : 0.8 },
                  },
                };
              },
              dispose() {},
            },
          };
        },
      },
    };

    // Cold frame 1: reads once and caches resolved material facts for (handle, revision=1).
    const first = cache.read(fakeWorld as never, 42 as never);
    expect(first?.revision).toBe(1);
    expect(first?.asset.values?.roughness).toBe(0.4);
    expect(snapshotCalls).toBe(1);
    expect(deepReadCalls).toBe(1);

    // 120 steady frames at revision=1: 0 snapshot() and 0 read() deep-clones!
    for (let frame = 0; frame < 120; frame += 1) {
      const hit = cache.read(fakeWorld as never, 42 as never);
      expect(hit).toBe(first);
    }
    expect(snapshotCalls).toBe(1);
    expect(deepReadCalls).toBe(1);

    // Mutate material to revision=2: invalidates cleanly and reads exactly once.
    currentRev = 2;
    const updated = cache.read(fakeWorld as never, 42 as never);
    expect(updated?.revision).toBe(2);
    expect(updated?.asset.values?.roughness).toBe(0.8);
    expect(snapshotCalls).toBe(2);
    expect(deepReadCalls).toBe(2);
  });

  it('keeps world-space skinned vertex positions invariant to non-identity [10, 5, -3] root Transform', () => {
    const world = new World();
    world.components.register(Skin).unwrap();

    // Skeleton with 2 joints: joint 0 bind at origin, joint 1 bind at [0, 2, 0] (invBind y = -2).
    const ibm = new Float32Array(32);
    ibm[0] = ibm[5] = ibm[10] = ibm[15] = 1;
    ibm[16] = ibm[21] = ibm[26] = ibm[31] = 1;
    ibm[29] = -2;

    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const skelHandle = assets
      .create({ kind: 'skeleton', jointCount: 2, inverseBindMatrices: ibm })
      .unwrap();

    const upsertedByEntity = new Map<number, KernelStandardRenderObjectInput>();
    const objectByEntity = new Map<number, number>();
    let nextObjId = 100;
    let skinBindingsCount = 0;
    const mockSource = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 1,
      allocateSkinRange: () => 0,
      getObjectId: (eid: number) => objectByEntity.get(eid),
      getObjectByObjectId: () => undefined,
      syncIncremental: (input: { upserts?: readonly KernelStandardRenderObjectInput[] }) => {
        for (const u of input.upserts ?? []) {
          upsertedByEntity.set(u.entityId, u);
          if (!objectByEntity.has(u.entityId)) objectByEntity.set(u.entityId, nextObjId++);
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 1 });
      },
      commitSceneDelta: (cb: (w: SceneDeltaWriter) => void) => {
        cb({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints(b) {
            skinBindingsCount += b.length;
          },
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
      dispose() {},
    } as unknown as KernelSceneSource;

    const joint0 = world
      .spawn({
        component: Transform,
        data: { pos: [10, 5, -3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    const joint1 = world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: ChildOf, data: { parent: joint0 } },
      )
      .unwrap();

    // Skinned entity ALSO carries non-identity [10, 5, -3] + 90-deg Y rotation (matching tower automatons).
    const s = Math.SQRT1_2;
    const skinnedEntity = world
      .spawn(
        {
          component: Transform,
          data: { pos: [10, 5, -3], quat: [0, s, 0, s], scale: [1, 1, 1] },
        },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
        {
          component: Skin,
          data: {
            skeleton: skelHandle,
            joints: new Uint32Array([Number(joint0), Number(joint1)]),
          },
        },
      )
      .unwrap();

    const bridge = new EcsSceneBridge<World>(mockSource, { autoSyncAssets: false });
    bridge.sync(world).unwrap();

    const rowId = bridge.resolveMemberEntityId(skinnedEntity, 0, 0);
    expect(rowId).toBeDefined();
    const upsert = upsertedByEntity.get(rowId as number);
    expect(upsert).toBeDefined();
    expect(upsert?.skinSlot).toBe(1);
    expect(upsert?.frustumCulled).toBe(false);
    // Object world matrix MUST be identity so KERNEL_SKIN_MATRIX / KERNEL_SKIN_MATRIX_U32 never double-apply [10, 5, -3].
    expect(Array.from(upsert?.worldMatrix ?? [])).toEqual([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    expect(skinBindingsCount).toBe(2);

    // Slab slot for the skinned entity keeps objectId = 0 so moving root Transform does not overwrite obj.world.
    const slabs = getWorldNativeSlabs(world);
    const eSlot = slabs?.slotOfEntity(Number(skinnedEntity));
    expect(eSlot).toBeDefined();
    expect(slabs?.hierarchy.view(eSlot as number)[1]).toBe(0);

    // Evaluate final world vertex position for bind vertex v_bind = [0, 2, 0, 1] weighted 100% to joint1:
    // joint1World = T(10, 7, -3), invBind1 = T(0, -2, 0) => jointMat1 = T(10, 5, -3).
    // skin_mat = obj.world (I) * jointMat1 => v_world = [10, 5 + 2, -3] = [10, 7, -3] (NOT [20, 12, -6]!).
    const m = upsert?.worldMatrix as Float32Array;
    const j1Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 5, -3, 1];
    const vx = 0;
    const vy = 2;
    const vz = 0;
    const bx = j1Mat[0] * vx + j1Mat[4] * vy + j1Mat[8] * vz + j1Mat[12];
    const by = j1Mat[1] * vx + j1Mat[5] * vy + j1Mat[9] * vz + j1Mat[13];
    const bz = j1Mat[2] * vx + j1Mat[6] * vy + j1Mat[10] * vz + j1Mat[14];
    const wx = m[0] * bx + m[4] * by + m[8] * bz + m[12];
    const wy = m[1] * bx + m[5] * by + m[9] * bz + m[13];
    const wz = m[2] * bx + m[6] * by + m[10] * bz + m[14];
    expect([wx, wy, wz]).toEqual([10, 7, -3]);
  });

  it('sub-chunks wide 360-degree 128-instance rings into 8 tight spatial sectors for frustum culling', () => {
    const world = new World();
    const records = new Map<
      number,
      UpsertObjectInput & {
        localBoundsMin: [number, number, number];
        localBoundsMax: [number, number, number];
        objFlags: number;
      }
    >();
    const idByEntity = new Map<number, number>();
    const batches = new Map<number, SceneInstancedBatchInput>();
    let nextId = 500;

    const mockSource = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 0,
      getObjectId: (eid: number) => idByEntity.get(eid),
      getObjectByObjectId: (oid: number) => records.get(oid),
      syncIncremental: (input: {
        upserts?: readonly KernelStandardRenderObjectInput[];
        removedEntityIds?: readonly number[];
      }) => {
        for (const rid of input.removedEntityIds ?? []) {
          const oid = idByEntity.get(rid);
          if (oid !== undefined) {
            records.delete(oid);
            batches.delete(oid);
            idByEntity.delete(rid);
          }
        }
        for (const u of input.upserts ?? []) {
          let oid = idByEntity.get(u.entityId);
          if (oid === undefined) {
            oid = nextId++;
            idByEntity.set(u.entityId, oid);
          }
          records.set(oid, {
            objectId: oid as never,
            meshId: 1 as never,
            materialId: 1 as never,
            submeshStart: 0,
            layerMask: 1,
            objFlags: 15,
            queue: 2000,
            skinSlot: 0,
            entityOrder: 0,
            localBoundsMin: [-0.5, -0.5, -0.5],
            localBoundsMax: [0.5, 0.5, 0.5],
          });
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 0 });
      },
      commitSceneDelta: (cb: (w: SceneDeltaWriter) => void) => {
        cb({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances(b: SceneInstancedBatchInput) {
            batches.set(Number(b.objectId), b);
          },
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
      dispose() {},
    } as unknown as KernelSceneSource;

    // 128 instances arranged in a 360-degree ring of radius 23m around origin.
    const count = 128;
    const transforms = new Float32Array(count * 16);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const o = i * 16;
      transforms[o] = transforms[o + 5] = transforms[o + 10] = transforms[o + 15] = 1;
      transforms[o + 12] = Math.cos(a) * 23;
      transforms[o + 13] = 2;
      transforms[o + 14] = Math.sin(a) * 23;
    }

    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const ringEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
        { component: Instances, data: { transforms } },
      )
      .unwrap();

    const bridge = new EcsSceneBridge<World>(mockSource, { autoSyncAssets: false });
    bridge.sync(world).unwrap();

    // Partitioned into 8 spatial 45-degree wedges of 16 instances each (total = 128, 0 row explosion).
    expect(records.size).toBe(8);
    expect(batches.size).toBe(8);
    let totalInstances = 0;
    let visibleInPositiveXHalfSpace = 0;
    for (const [oid, b] of batches) {
      expect(b.instanceCount).toBeGreaterThanOrEqual(15);
      expect(b.instanceCount).toBeLessThanOrEqual(17);
      totalInstances += b.instanceCount;
      const rec = records.get(oid);
      expect(rec).toBeDefined();
      const spanX = (rec?.localBoundsMax[0] ?? 0) - (rec?.localBoundsMin[0] ?? 0);
      const spanZ = (rec?.localBoundsMax[2] ?? 0) - (rec?.localBoundsMin[2] ?? 0);
      // Each wedge AABB is tightly bounded (< 20m vs 46m full ring) and excludes the [0, 0] center!
      expect(spanX).toBeLessThan(20);
      expect(spanZ).toBeLessThan(20);
      const containsOrigin =
        (rec?.localBoundsMin[0] ?? 0) <= 0 &&
        (rec?.localBoundsMax[0] ?? 0) >= 0 &&
        (rec?.localBoundsMin[2] ?? 0) <= 0 &&
        (rec?.localBoundsMax[2] ?? 0) >= 0;
      expect(containsOrigin).toBe(false);
      // Camera at x = +12 looking strictly +X (near plane x >= 12): only +X wedges intersect!
      if ((rec?.localBoundsMax[0] ?? 0) >= 12) visibleInPositiveXHalfSpace += b.instanceCount;
    }
    expect(totalInstances).toBe(128);
    expect(visibleInPositiveXHalfSpace).toBeLessThanOrEqual(64);

    // Dynamic frame rotation reuses the exact 8 sub-batch objectIds with 0 new row allocations.
    const prevIds = [...records.keys()].sort();
    for (let i = 0; i < count; i++) {
      const a = ((i + 0.5) / count) * Math.PI * 2;
      transforms[i * 16 + 12] = Math.cos(a) * 23;
      transforms[i * 16 + 14] = Math.sin(a) * 23;
    }
    world.set(ringEntity, Instances, { transforms }).unwrap();
    bridge.sync(world).unwrap();
    expect([...records.keys()].sort()).toEqual(prevIds);
  });

  it('propagates NativeSlab transforms for recycled entities (gen >= 1) and same-frame slot reuse without rowId collision', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const objectByRow = new Map<number, number>();
    const worldByObjectId = new Map<number, Float32Array>();
    let nextObjId = 1;
    const mockSource = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 0,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getObjectId: (rid: number) => objectByRow.get(rid),
      getObjectByObjectId: () => undefined,
      mirrorObjectWorld: (oid: number, mat: Float32Array) => {
        worldByObjectId.set(oid, mat.slice());
      },
      syncIncremental: (input: {
        upserts?: readonly KernelStandardRenderObjectInput[];
        removedEntityIds?: readonly number[];
      }) => {
        for (const rid of input.removedEntityIds ?? []) {
          const oid = objectByRow.get(rid);
          if (oid !== undefined) worldByObjectId.delete(oid);
          objectByRow.delete(rid);
        }
        for (const u of input.upserts ?? []) {
          let oid = objectByRow.get(u.entityId);
          if (oid === undefined) {
            oid = nextObjId++;
            objectByRow.set(u.entityId, oid);
          }
          worldByObjectId.set(oid, u.worldMatrix.slice());
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 0 });
      },
      commitSceneDelta: (cb: (w: SceneDeltaWriter) => void) => {
        cb({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
      dispose() {},
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge<World>(mockSource, { autoSyncAssets: false });

    const first = world
      .spawn(
        { component: Transform, data: { pos: [1, 2, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    bridge.sync(world).unwrap();

    // Same-frame despawn + spawn reuses the slot with generation >= 1 (eNum >= 0x0100_0000).
    world.despawn(first).unwrap();
    const recycled = world
      .spawn(
        { component: Transform, data: { pos: [4, 5, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    expect(Number(recycled) >>> 24).toBeGreaterThanOrEqual(1);
    bridge.sync(world).unwrap();

    const recycledRowId = bridge.resolveMemberEntityId(recycled, 0, 0);
    expect(recycledRowId).toBeDefined();
    const recycledObjId = objectByRow.get(recycledRowId as number);
    expect(recycledObjId).toBeDefined();

    // Now move the recycled entity's Transform incrementally and verify NativeSlab updates its GPU world matrix.
    world
      .set(recycled, Transform, { pos: [42, -17, 99], quat: [0, 0, 0, 1], scale: [1, 1, 1] })
      .unwrap();
    bridge.sync(world).unwrap();

    const updatedWorld = worldByObjectId.get(recycledObjId as number);
    expect(updatedWorld).toBeDefined();
    expect([updatedWorld?.[12], updatedWorld?.[13], updatedWorld?.[14]]).toEqual([42, -17, 99]);
  });
});
