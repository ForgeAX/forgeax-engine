import { Disabled, World } from '@forgeax/engine-ecs';
import { getWorldNativeSlabs } from '@forgeax/engine-ecs/externalization';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { mat4 } from '@forgeax/engine-math';
import type {
  BufferId,
  KernelSceneSource,
  KernelStandardRenderObjectInput,
  MeshId,
  SceneDeltaWriter,
  SceneInstancedBatchInput,
  SkinVelBufferApi,
  UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  buildCompositeFrameInputFromHost,
  KernelBridgeRowState,
  kernelErr,
  OBJ_FLAG_FRUSTUM_CULLED,
  ok,
  resolveVelocityPassPlan,
} from '@forgeax/engine-render-kernel';
import { ChildOf, GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  KernelSceneObjects,
  OBJ_FLAG_STATIC,
  OP_UPSERT_OBJECTS,
  SceneDeltaWriter as RealSceneDeltaWriter,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { EcsAssetBridge, MaterialRevisionCache } from '../bridge/asset-bridge.js';
import { EcsSceneBridge } from '../bridge/ecs-scene-bridge.js';
import { VolumetricCloudLayer } from '../cloud/component.js';
import { EcsCloudSync } from '../cloud/syncer/cloud-sync.js';
import {
  Instances,
  Layer,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../components/index.js';
import { VisibilityStateValue as V, Visibility } from '../components/visibility.js';
import { Materials } from '../index.js';
import { createBuiltinWaterFeatureSyncer } from '../kernel/kernel-surface-subsystem.js';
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

  it('keeps cloud resources idle in empty and water-only worlds', () => {
    const world = new World();
    const bridge = new EcsSceneBridge<{ waterCount: number }>();
    const waterSync = vi.fn();
    bridge.registerFeature(createBuiltinWaterFeatureSyncer((w) => w.waterCount > 0, waterSync));
    const clouds = new EcsCloudSync();
    const host = {
      enableLayer: vi.fn(() => {
        throw new Error('No volume material was supplied');
      }),
      setFeatureEnabled: vi.fn(() => true),
      resolveTexture: vi.fn(() => undefined),
    };

    for (const waterCount of [0, 2]) {
      const frame = bridge.syncFrame(
        { waterCount },
        { setTransforms() {} },
        waterCount ? 0.032 : 0.016,
        0.016,
      );
      clouds.sync(world, host, [], undefined);
      const active = waterCount ? 1 : 0;
      expect(frame.activeFeatureSyncers).toBe(active);
      expect(waterSync).toHaveBeenCalledTimes(active);
      expect(clouds.status()).toEqual({ active: false, feature: undefined, issue: undefined });
    }

    world.spawn({ component: VolumetricCloudLayer, data: { thicknessMeters: 1200 } }).unwrap();
    clouds.sync(world, host, [], undefined);
    expect(clouds.status().issue).toMatchObject({
      kind: 'invalid-layer',
      error: { detail: { field: 'material' } },
    });
    expect(host.enableLayer).not.toHaveBeenCalled();
    expect(host.setFeatureEnabled).not.toHaveBeenCalled();
    expect(host.resolveTexture).not.toHaveBeenCalled();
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

  function instanceRing(clusterMesh = true, supportsScene4Bgl = true) {
    let reject = false;
    const world = new World();
    const updates: KernelStandardRenderObjectInput[] = [];
    const published = new Map<number, KernelStandardRenderObjectInput>();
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
    const rows = new Map<
      number,
      { objFlags: number; localBoundsMin: number[]; localBoundsMax: number[] }
    >();
    let nextId = 500;
    const worlds = new Map<number, Float32Array>();

    const mockSource = {
      namespace: 'ecs',
      internalObjects: { rows },
      hasMeshClusterLod: (key: number) => clusterMesh && key === meshHandle,
      scopeKey: (key: number) => key,
      getObjectCullMode: () => 'back',
      supportsScene4Bgl,
      hasTransparent: false,
      skinnedObjectCount: 0,
      getObjectId: (eid: number) => idByEntity.get(eid),
      mirrorObjectWorld: (oid: number, matrix: Float32Array) => worlds.set(oid, matrix.slice()),
      getObjectByObjectId: (oid: number) => {
        const record = records.get(oid);
        return record && Object.assign(record, { world: worlds.get(oid), offset: 0 });
      },
      syncIncremental: (input: {
        upserts?: readonly KernelStandardRenderObjectInput[];
        removedEntityIds?: readonly number[];
      }) => {
        if (reject) return kernelErr('kernel-pass-resource-conflict', 'test', 'scene', 'retry');
        for (const rid of input.removedEntityIds ?? []) {
          const oid = idByEntity.get(rid);
          if (oid !== undefined) {
            records.delete(oid);
            worlds.delete(oid);
            rows.delete(rid);
            published.delete(oid);
            batches.delete(oid);
            idByEntity.delete(rid);
          }
        }
        for (const u of input.upserts ?? []) {
          updates.push(u);
          let oid = idByEntity.get(u.entityId);
          if (oid === undefined) {
            oid = nextId++;
            idByEntity.set(u.entityId, oid);
          }
          worlds.set(oid, new Float32Array(u.worldMatrix));
          published.set(oid, u);
          rows.set(u.entityId, {
            objFlags: u.frustumCulled === false ? 0 : OBJ_FLAG_FRUSTUM_CULLED,
            localBoundsMin: [-0.5, -0.5, -0.5],
            localBoundsMax: [0.5, 0.5, 0.5],
          });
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
    return {
      bridge,
      world,
      records,
      updates,
      rows,
      worlds,
      published,
      batches,
      setRejected: (value: boolean) => {
        reject = value;
      },
      count,
      ringEntity,
      transforms,
      meshHandle,
      matHandle,
    };
  }

  it('keeps defaults for missing mesh options and applies authored shadow and layer changes', () => {
    const { world, bridge, ringEntity, meshHandle, matHandle, updates } = instanceRing(false);
    world.despawn(ringEntity).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, -3] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    const get = vi.spyOn(world, 'get');
    const sync = () => {
      updates.length = 0;
      bridge.sync(world).unwrap();
      return updates.at(-1);
    };
    try {
      expect(sync()).toMatchObject({ castShadow: true, receiveShadow: true, renderOrder: 32768 });
      expect(
        get.mock.calls.filter(
          ([e, c]) => e === entity && (c === Instances || c === Layer || c === ShadowParticipation),
        ),
      ).toHaveLength(0);
      world
        .addComponent(entity, { component: ShadowParticipation, data: { cast: false } })
        .unwrap();
      world.addComponent(entity, { component: Layer, data: { value: -3 } }).unwrap();
      expect(sync()).toMatchObject({ castShadow: false, receiveShadow: true, renderOrder: 32765 });
      world.set(entity, ShadowParticipation, { cast: true, receive: false }).unwrap();
      world.set(entity, Layer, { value: 4 }).unwrap();
      expect(sync()).toMatchObject({ castShadow: true, receiveShadow: false, renderOrder: 32772 });
    } finally {
      get.mockRestore();
      bridge.dispose();
    }
  });

  it('resolves shared velocity programs once per collection and checks again next time', () => {
    const { world, bridge, ringEntity, meshHandle, matHandle } = instanceRing(false);
    world.despawn(ringEntity).unwrap();
    const other = testAssets(world)
      .create(Materials.standard({ baseColor: [0, 0, 1, 1] }))
      .unwrap();
    for (const material of [matHandle, other, matHandle]) {
      world
        .spawn(
          { component: Transform, data: { pos: [1, 0, -3] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
    }
    const resolve = vi.spyOn(EcsAssetBridge.prototype, 'resolveCustomVelocityProgram');
    const api: SkinVelBufferApi = {
      createBuffer: () => ok(1 as BufferId),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
    };
    const collect = () =>
      bridge.collectVelocityDraws(
        () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false }),
        api,
      );
    try {
      bridge.sync(world).unwrap();
      expect(collect()).toHaveLength(3);
      expect(resolve).toHaveBeenCalledTimes(2);
      const resolved = () => new Set(resolve.mock.calls.map(([, asset]) => asset));
      const first = resolved();
      expect(first.size).toBe(2);
      expect(first.has(undefined)).toBe(false);
      resolve.mockClear();
      expect(collect()).toHaveLength(3);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(resolved()).toEqual(first);
    } finally {
      resolve.mockRestore();
      bridge.dispose();
    }
  });

  it('uses the submitted pose across repeated preparations, pending pipelines and reset', () => {
    const { bridge, world, ringEntity, meshHandle, matHandle } = instanceRing(false);
    world.despawn(ringEntity).unwrap();
    const spawn = (x: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: [x, 0, -3] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
    let entity = spawn(1);
    const collect = () => {
      bridge.sync(world).unwrap();
      const draws = bridge.collectVelocityDraws(() => ({
        meshId: 1,
        vertexCount: 24,
        indexCount: 36,
        isUint32Index: false,
      }));
      const draw = draws[0];
      if (!draw) throw new Error('Missing rigid velocity draw');
      return [draw.currModel[12], draw.prevModel[12], draw.writeVelocity];
    };
    const move = (x: number) => world.set(entity, Transform, { pos: [x, 0, -3] }).unwrap();
    try {
      expect(collect()).toEqual([1, 1, false]);
      bridge.notifyFrameReceipt('ready');
      move(2);
      expect(collect()).toEqual([2, 1, true]);
      expect(collect()).toEqual([2, 1, true]);
      bridge.notifyFrameReceipt('pending-pipelines');
      move(3);
      expect(collect()).toEqual([3, 1, true]);
      bridge.notifyFrameReceipt('ready');
      expect(collect()).toEqual([3, 3, false]);
      bridge.resetVelocityHistory();
      move(4);
      expect(collect()).toEqual([4, 4, false]);
      bridge.notifyFrameReceipt('ready');
      world.despawn(entity).unwrap();
      entity = spawn(5);
      expect(collect()).toEqual([5, 5, false]);
    } finally {
      bridge.dispose();
    }
  });

  it('publishes only changed membership for 1000 instances across hierarchy edits and handle reuse', () => {
    const { bridge, world, records, worlds, ringEntity, meshHandle, matHandle, transforms } =
      instanceRing();
    const four = transforms.slice(0, 4 * 16);
    world.set(ringEntity, Instances, { transforms: four }).unwrap();
    world.addComponent(ringEntity, { component: Visibility, data: {} }).unwrap();
    const root = world.spawn({ component: Visibility, data: {} }).unwrap();
    const branch = world.spawn({ component: ChildOf, data: { parent: root } }).unwrap();
    const add = (x: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: [x, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
          { component: Instances, data: { transforms: four } },
        )
        .unwrap();
    const inherited = add(1);
    const pinned = add(2);
    for (const e of [inherited, pinned])
      world.addComponent(e, { component: ChildOf, data: { parent: branch } }).unwrap();
    world.addComponent(pinned, { component: Visibility, data: { state: V.visible } }).unwrap();
    for (let i = 3; i < 250; i++) add(i);
    const sync = (upserts: number, removed: number, total: number) => {
      bridge.sync(world, { clusterLodEnabled: true }).unwrap();
      expect(bridge.lastSyncStats).toMatchObject({ upserts, removed });
      expect(records.size).toBe(total);
    };
    sync(1000, 0, 1000);
    const fixed = bridge.resolveMemberObjectSlot(pinned);
    expect(fixed).toBeDefined();
    world.set(ringEntity, Visibility, { state: V.hidden }).unwrap();
    sync(0, 4, 996);
    expect(bridge.resolveMemberObjectSlot(ringEntity)).toBeUndefined();
    world.set(ringEntity, Visibility, { state: V.visible }).unwrap();
    sync(4, 0, 1000);
    world.set(ringEntity, Visibility, { state: V.hidden }).unwrap();
    world.set(ringEntity, Visibility, { state: V.visible }).unwrap();
    sync(0, 0, 1000);
    world.set(root, Visibility, { state: V.hidden }).unwrap();
    sync(0, 4, 996);
    expect(bridge.resolveMemberObjectSlot(inherited)).toBeUndefined();
    expect(bridge.resolveMemberObjectSlot(pinned)).toBe(fixed);
    world.removeComponent(root, Visibility).unwrap();
    sync(4, 0, 1000);
    const plain = add(250);
    sync(4, 0, 1004);
    const explicit = add(251);
    world.addComponent(explicit, { component: Visibility, data: {} }).unwrap();
    world.set(ringEntity, Transform, { pos: [10, 0, 0] }).unwrap();
    sync(8, 0, 1008);
    const x = (e: typeof ringEntity) => worlds.get(Number(bridge.resolveMemberObjectSlot(e)))?.[12];
    expect(x(ringEntity)).toBe(33);
    world.despawn(explicit).unwrap();
    const replacement = add(252);
    world.addComponent(replacement, { component: Visibility, data: {} }).unwrap();
    sync(4, 4, 1008);
    expect(bridge.resolveMemberObjectSlot(explicit)).toBeUndefined();
    expect(x(replacement)).toBe(275);
    expect(x(plain)).toBe(273);
    bridge.dispose();
  });

  it('checks winding only for moved primitives and descendants whose world transforms changed', () => {
    const { world, bridge, ringEntity, meshHandle, matHandle, worlds } = instanceRing(false);
    world.removeComponent(ringEntity, Instances).unwrap();
    const parent = world.spawn({ component: Transform, data: {} }).unwrap();
    const other = world.spawn({ component: Transform, data: {} }).unwrap();
    const leaf = world
      .spawn(
        { component: Transform, data: { pos: [3, 0, 0] } },
        { component: ChildOf, data: { parent } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    const check = (sign: number, expected: number) => {
      bridge.sync(world).unwrap();
      expect(bridge.lastSyncStats.upserts).toBe(expected);
      expect(worlds.get(Number(bridge.resolveMemberObjectSlot(leaf)))?.[0]).toBe(sign);
    };
    check(1, 2);
    const read = vi.spyOn(world, 'get');
    try {
      world.set(other, Transform, { pos: [4, 2, 0] }).unwrap();
      check(1, 0);
      expect(
        read.mock.calls.some(([id, component]) => id === ringEntity && component === Transform),
      ).toBe(false);
      world.set(parent, Transform, { scale: [-1, 1, 1] }).unwrap();
      check(-1, 1);
      world.set(parent, Transform, { pos: [12, 2, 0] }).unwrap();
      check(-1, 0);
      world.set(leaf, ChildOf, { parent: other }).unwrap();
      check(1, 1);
      world.set(leaf, Transform, { scale: [1, 1, -1] }).unwrap();
      check(1, 1);
      check(1, 0);
    } finally {
      read.mockRestore();
      bridge.dispose();
    }
  });

  it('keeps parent motion and reparenting aligned with depth at a fixed translated origin', () => {
    const { world, bridge, ringEntity, worlds } = instanceRing(false);
    world.removeComponent(ringEntity, Instances).unwrap();
    const makeRoot = (x: number) =>
      world.spawn({ component: Transform, data: { pos: [x, 0, 0] } }).unwrap();
    const a = makeRoot(18000);
    const b = makeRoot(18010);
    const mid = world
      .spawn(
        { component: Transform, data: { pos: [3, 0, 0] } },
        { component: ChildOf, data: { parent: a } },
      )
      .unwrap();
    world.addComponent(ringEntity, { component: ChildOf, data: { parent: mid } }).unwrap();
    world.set(ringEntity, Transform, { pos: [2, 0, 0] }).unwrap();
    const check = (x: number, previous: number) => {
      propagateTransforms(world).unwrap();
      bridge.sync(world, { preViewTranslation: [-18000, 0, 0] }).unwrap();
      const slot = bridge.resolveMemberObjectSlot(ringEntity);
      const row = worlds.get(Number(slot));
      expect(row?.[12]).toBe(x);
      const draws = bridge.collectVelocityDraws(() => ({
        meshId: 1,
        vertexCount: 24,
        indexCount: 36,
        isUint32Index: false,
      }));
      expect(draws).toHaveLength(1);
      expect(draws[0]?.currModel).toEqual(row);
      expect(draws[0]?.prevModel[12]).toBe(previous);
      bridge.notifyFrameReceipt('ready');
    };
    try {
      check(5, 5);
      world.set(a, Transform, { pos: [18004, 0, 0] }).unwrap();
      check(9, 5);
      world.set(mid, ChildOf, { parent: b }).unwrap();
      check(15, 9);
      check(15, 15);
      expect(bridge.lastSyncStats.upserts).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('retains deletions across rejected origin changes, rollback=%s', (rollback) => {
    const { world, bridge, ringEntity, records, worlds, rows, batches, setRejected } =
      instanceRing();
    const sync = (x: number) =>
      bridge.sync(world, { clusterLodEnabled: true, preViewTranslation: [x, 0, 0] });
    try {
      sync(-17024).unwrap();
      expect(records.size).toBe(128);
      world.despawn(ringEntity).unwrap();
      setRejected(true);
      expect(sync(-17408).ok).toBe(false);
      expect(sync(-17408).ok).toBe(false);
      expect(records.size).toBe(128);
      setRejected(false);
      const x = rollback ? -17024 : -17408;
      sync(x).unwrap();
      expect([records.size, worlds.size, rows.size, batches.size]).toEqual([0, 0, 0, 0]);
      expect(bridge.lastSyncStats.removed).toBe(128);
      sync(x).unwrap();
      expect(bridge.lastSyncStats.removed).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it('replays refused out-of-band submissions in the active translated view', () => {
    const { world, bridge, ringEntity, worlds, setRejected } = instanceRing();
    const sync = () =>
      bridge.sync(world, { preViewTranslation: [-17024, 0, 0], clusterLodEnabled: true }).unwrap();
    const offset = () => worlds.get(Number(bridge.resolveMemberObjectSlot(ringEntity)))?.[12];
    try {
      sync();
      setRejected(true);
      bridge.reupsertEntities(world, [Number(ringEntity)]);
      setRejected(false);
      sync();
      expect(bridge.lastSyncStats.upserts).toBe(128);
      expect(offset()).toBe(-17024 + 23);
      bridge.reupsertEntities(world, [Number(ringEntity)]);
      expect(offset()).toBe(-17024 + 23);
      sync();
      expect(bridge.lastSyncStats.upserts).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it('replays rejected origin changes once, including the return to absolute rows', () => {
    const { world, bridge, ringEntity, worlds, setRejected } = instanceRing();
    const sync = (x: number) =>
      bridge.sync(world, {
        preViewTranslation: x ? [x, 0, 0] : undefined,
        clusterLodEnabled: true,
      });
    const offset = () => worlds.get(Number(bridge.resolveMemberObjectSlot(ringEntity)))?.[12];
    sync(0).unwrap();
    for (const [from, to] of [
      [0, -17024],
      [-17024, -17408],
      [-17408, 0],
    ] as const) {
      setRejected(true);
      expect(sync(to).ok).toBe(false);
      expect(offset()).toBe(from + 23);
      setRejected(false);
      sync(to).unwrap();
      expect(bridge.lastSyncStats.upserts).toBe(128);
      expect(offset()).toBe(to + 23);
      sync(to).unwrap();
      expect(bridge.lastSyncStats.upserts).toBe(0);
    }
    bridge.dispose();
  });

  it('keeps concurrent renderer removals, instance writes and global invalidations', () => {
    const { bridge, world, ringEntity, meshHandle, matHandle, transforms, worlds, published } =
      instanceRing();
    const other = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
        { component: Layer, data: { value: 14 } },
        { component: ShadowParticipation, data: { cast: false } },
      )
      .unwrap();
    const control = world.spawn({ component: Visibility, data: {} }).unwrap();
    const sync = (x = 0) => {
      bridge.sync(world, { clusterLodEnabled: true, preViewTranslation: [x, 0, 0] }).unwrap();
      return bridge.lastSyncStats.upserts;
    };
    expect(sync()).toBe(129);
    const row = () => published.get(Number(bridge.resolveMemberObjectSlot(other)));
    expect(row()).toMatchObject({ castShadow: false, renderOrder: 32782 });
    world.set(control, Visibility, { state: V.hidden }).unwrap();
    world.removeComponent(other, ShadowParticipation).unwrap();
    world.removeComponent(other, Layer).unwrap();
    const next = transforms.slice(0, 4 * 16);
    next[12] = 88;
    world.set(ringEntity, Instances, { transforms: next }).unwrap();
    expect(sync()).toBe(5);
    expect(row()).toMatchObject({ castShadow: true, renderOrder: 32768 });
    expect(worlds.get(Number(bridge.resolveMemberObjectSlot(ringEntity)))?.[12]).toBe(88);
    world.set(control, Visibility, { state: V.visible }).unwrap();
    expect(sync()).toBe(0);
    expect(sync(8)).toBe(5);
    expect(sync(8)).toBe(0);
    expect(sync()).toBe(5);
    bridge.dispose();
  });

  it('only culls proven offscreen rigid depth and retains motion for re-entry', () => {
    // The fixture has no compute dispatch. Use the CPU transform reader for moving rows.
    const { bridge, world, ringEntity, rows } = instanceRing(false, false);
    world.removeComponent(ringEntity, Instances).unwrap();
    const camera = {
      viewProj: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      width: 800,
      height: 450,
    };
    const rec = () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false });
    const sample = (x: number, scale = 1, status = 'ready') => {
      world.set(ringEntity, Transform, { pos: [x, 0, 0.5], scale: [scale, 1, 1] }).unwrap();
      propagateTransforms(world);
      bridge.sync(world).unwrap();
      const draws = bridge.collectVelocityDraws(
        rec,
        undefined,
        true,
        false,
        false,
        false,
        undefined,
        false,
        camera,
      );
      bridge.notifyFrameReceipt(status);
      return draws;
    };
    expect(sample(0)).toHaveLength(1);
    expect(sample(4, 1, 'pending-pipelines')).toHaveLength(0);
    expect(sample(0.25)[0]?.prevModel[12]).toBe(0);
    // A one-pixel overlap with the jitter guard must survive.
    expect(sample(1.502)).toHaveLength(1);
    expect(sample(2, -3)).toHaveLength(1);
    expect(sample(4)).toHaveLength(0);
    expect(sample(5)).toHaveLength(0);
    const reentered = sample(0);
    expect(reentered).toHaveLength(1);
    const [moved] = reentered;
    expect(moved?.prevModel[12]).toBe(5);
    expect(moved?.currModel[12]).toBe(0);
    expect(moved?.writeVelocity).toBe(true);
    expect(sample(8)).toHaveLength(0);
    expect(bridge.collectVelocityDraws(rec)).toHaveLength(1);
    world.set(ringEntity, MeshRenderer, { frustumCulled: false }).unwrap();
    expect(sample(8)).toHaveLength(1);
    world.set(ringEntity, MeshRenderer, { frustumCulled: true }).unwrap();
    expect(sample(8)).toHaveLength(0);
    for (const row of rows.values()) row.localBoundsMin[0] = Number.NaN;
    expect(
      bridge.collectVelocityDraws(
        rec,
        undefined,
        true,
        false,
        false,
        false,
        undefined,
        false,
        camera,
      ),
    ).toHaveLength(1);
    rows.clear();
    expect(
      bridge.collectVelocityDraws(
        rec,
        undefined,
        true,
        false,
        false,
        false,
        undefined,
        false,
        camera,
      ),
    ).toHaveLength(1);
    bridge.dispose();
  });

  it('retains intersecting rigid velocity bounds with reverse depth and a resized jitter guard', () => {
    const { bridge, world, ringEntity } = instanceRing(false, false);
    world.removeComponent(ringEntity, Instances).unwrap();
    const rec = () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false });
    const camera = { viewProj: mat4.create(), width: 800, height: 800 };
    // Right-handed view looking down -Z. Half-extents of the test cube are 0.5.
    const sample = (x: number, z: number) => {
      world.set(ringEntity, Transform, { pos: [x, 0, z] }).unwrap();
      propagateTransforms(world);
      bridge.sync(world).unwrap();
      const draws = bridge.collectVelocityDraws(
        rec,
        undefined,
        true,
        false,
        false,
        false,
        undefined,
        false,
        camera,
      );
      bridge.notifyFrameReceipt('ready');
      return draws.length;
    };
    mat4.perspectiveReverseZ(camera.viewProj, Math.PI / 2, 1, 1, 100);
    expect(sample(0, 3)).toBe(0);
    expect(sample(0, -0.49)).toBe(0);
    expect(sample(0, -0.51)).toBe(1);
    expect(sample(0, -100.49)).toBe(1);
    expect(sample(0, -100.51)).toBe(0);
    // At depth 10, the conservative two-pixel guard spans 0.05 or 0.1 world units.
    expect(sample(10.08 + 0.5, -9.5)).toBe(0);
    camera.width = camera.height = 400;
    expect(sample(10.08 + 0.5, -9.5)).toBe(1);
    expect(sample(-10.08 - 0.5, -9.5)).toBe(1);
    expect(sample(-10.12 - 0.5, -9.5)).toBe(0);
    mat4.perspectiveReverseZ(camera.viewProj, Math.PI / 2, 1, 1, Infinity);
    expect(sample(0, -120000)).toBe(1);
    expect(sample(0, -0.49)).toBe(0);
    bridge.dispose();
  });

  it('keeps instance members when the holder alone is outside the velocity frustum', () => {
    const { bridge, world, ringEntity, count } = instanceRing(false);
    world.set(ringEntity, Transform, { pos: [-23, -2, 0] }).unwrap();
    propagateTransforms(world);
    bridge.sync(world).unwrap();
    const camera = {
      viewProj: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      width: 800,
      height: 450,
    };
    const rec = () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false });
    const draws = bridge.collectVelocityDraws(
      rec,
      undefined,
      true,
      false,
      false,
      false,
      undefined,
      false,
      camera,
    );
    expect(draws.reduce((n, d) => n + (d.instanceCount ?? 1), 0)).toBe(count);
    bridge.dispose();
  });

  it('keeps ordinary instance depth and velocity aligned with all submitted color members', () => {
    const { bridge, world, batches, count } = instanceRing();
    bridge.sync(world).unwrap();
    const draws = bridge.collectVelocityDraws(() => ({
      meshId: 1,
      vertexCount: 24,
      indexCount: 36,
      isUint32Index: false,
    }));
    expect([...batches.values()].reduce((n, batch) => n + batch.instanceCount, 0)).toBe(count);
    expect(draws.reduce((n, draw) => n + (draw.instanceCount ?? 1), 0)).toBe(count);
  });

  it('joins cluster depth to each retained color row instead of drawing the whole instance stream', () => {
    const { bridge, world, ringEntity, transforms, worlds } = instanceRing();
    let uploads = 0;
    const api: SkinVelBufferApi = {
      createBuffer() {
        return ok(++uploads as BufferId);
      },
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
    };
    const frame = (enabled: boolean, submit = true) => {
      bridge.sync(world, { clusterLodEnabled: enabled }).unwrap();
      const draws = bridge.collectVelocityDraws(
        () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false }),
        api,
        true,
        enabled,
      );
      bridge.notifyFrameReceipt(submit ? 'ready' : 'skipped');
      return draws;
    };
    for (const count of [128, 32, 33, 0, 33]) {
      world.set(ringEntity, Instances, { transforms: transforms.slice(0, count * 16) }).unwrap();
      const draws = frame(true);
      expect(draws).toHaveLength(count);
      for (const [i, draw] of draws.entries()) {
        const id = Number(bridge.resolveMemberObjectSlot(ringEntity, 0, i));
        expect(draw.objectId).toBe(id);
        expect(draw.currModel).toEqual(worlds.get(id));
        expect(draw.instanceBuf).toBeUndefined();
      }
    }
    const move = (x: number) => {
      const next = transforms.slice(0, 33 * 16);
      next[12] = x;
      world.set(ringEntity, Instances, { transforms: next }).unwrap();
    };
    move(100);
    frame(true, false);
    // Rejecting a view and aborting its enclosing batch can both report a discard.
    bridge.notifyFrameReceipt('failed');
    move(42);
    const moved = frame(true);
    expect(moved[0]?.prevModel[12]).toBe(23);
    expect(moved[0]?.currModel[12]).toBe(42);
    expect(moved.filter((item) => item.writeVelocity)).toEqual([moved[0]]);
    expect(frame(true)[0]?.writeVelocity).toBe(false);
    expect(uploads).toBe(0);
    expect(frame(false)).toMatchObject([{ instanceCount: 33 }]);
    expect(uploads).toBe(1);
    expect(frame(true)).toHaveLength(33);
  });

  it.each([
    { cluster: false, cast: true },
    { cluster: false, cast: false },
    { cluster: true, cast: true },
    { cluster: true, cast: false },
  ])('preserves velocity across virtual shadow toggles for cluster=$cluster cast=$cast', ({
    cluster,
    cast,
  }) => {
    const { bridge, world, ringEntity, worlds, batches, count, transforms } = instanceRing(cluster);
    world.addComponent(ringEntity, { component: ShadowParticipation, data: { cast } }).unwrap();
    let pairs: Float32Array | undefined;
    const api: SkinVelBufferApi = {
      createBuffer(_, bytes) {
        if (bytes) pairs = new Float32Array(bytes.slice().buffer);
        return ok(1 as BufferId);
      },
      writeBuffer(_, __, bytes) {
        pairs = new Float32Array(bytes.slice().buffer);
        return ok(undefined);
      },
      destroyBuffer: () => ok(undefined),
    };
    let previous = 23;
    for (const [frame, virtual] of [false, true, false].entries()) {
      const current = 23 + frame;
      const next = transforms.slice();
      next[12] = current;
      world.set(ringEntity, Instances, { transforms: next }).unwrap();
      bridge.sync(world, { clusterLodEnabled: true, virtualShadowMapEnabled: virtual }).unwrap();
      const expanded = cluster || (virtual && cast);
      expect(worlds.size).toBe(expanded ? count : 8);
      expect(batches.size).toBe(expanded ? 0 : 8);

      const draws = bridge.collectVelocityDraws(
        () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false }),
        api,
        true,
        true,
      );
      if (cluster) {
        expect(pairs).toBeUndefined();
        expect(draws).toHaveLength(count);
        expect(draws[0]?.prevModel[12]).toBe(previous);
        for (const [i, draw] of draws.entries()) {
          const id = bridge.resolveMemberObjectSlot(ringEntity, 0, i);
          expect(draw.objectId).toBe(id);
          expect(draw.currModel).toEqual(worlds.get(Number(id)));
        }
      } else {
        expect(draws).toMatchObject([{ instanceCount: count, instanceBuf: 1 }]);
        expect(pairs?.[28]).toBe(previous);
        for (let i = 0; i < count; i++) {
          expect(pairs?.slice(i * 32, i * 32 + 16)).toEqual(next.slice(i * 16, i * 16 + 16));
        }
      }
      bridge.notifyFrameReceipt('ready');
      previous = current;
    }
    bridge.dispose();
  });

  it('compacts depth pairs by current frustum while keeping submitted history by source ordinal', () => {
    const { world, bridge, ringEntity, transforms, records } = instanceRing(false);
    const box = Float32Array.of(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5);
    bridge.getMeshLocalAabb = () => box;
    const vp = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    let data: Float32Array = new Float32Array(0);
    let writes = 0;
    let rejectWrite = false;
    const api: SkinVelBufferApi = {
      createBuffer(_, bytes) {
        if (bytes) data = new Float32Array(bytes.slice().buffer);
        return ok(1 as BufferId);
      },
      writeBuffer(_, __, bytes) {
        if (rejectWrite)
          return kernelErr('kernel-pass-resource-conflict', 'test', 'write', 'retry');
        writes++;
        data = new Float32Array(bytes.slice().buffer);
        return ok(undefined);
      },
      destroyBuffer: () => ok(undefined),
    };
    const frame = (xs: number[], enabled = true, submit = true) => {
      const next = transforms.slice(0, xs.length * 16);
      xs.forEach((x, i) => {
        next[i * 16 + 12] = x;
        next[i * 16 + 13] = 0;
        next[i * 16 + 14] = 0.5;
      });
      world.set(ringEntity, Instances, { transforms: next }).unwrap();
      bridge.sync(world, { virtualShadowMapEnabled: true }).unwrap();
      expect(records.size).toBe(xs.length);
      const draws = bridge.collectVelocityDraws(
        () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false }),
        api,
        true,
        false,
        false,
        false,
        enabled ? vp : undefined,
      );
      bridge.notifyFrameReceipt(submit ? 'ready' : 'skipped');
      return draws.map((d) => d.instanceCount);
    };
    expect(frame([4, 1.5, 0])).toEqual([2]);
    expect([data[12], data[44]]).toEqual([1.5, 0]);
    expect(frame([4, 1.5, 0])).toEqual([2]);
    expect(writes).toBe(0);
    expect(frame([0, 4, 0], true, false)).toEqual([2]);
    expect(frame([1, 5, 0])).toEqual([2]);
    expect([data[12], data[28]]).toEqual([1, 4]);
    expect(frame([5, 6, 7])).toEqual([]);
    expect(frame([5, 0, 7])).toEqual([1]);
    expect([data[12], data[28]]).toEqual([0, 6]);
    expect(frame([5, 0, 7], false)).toEqual([3]);
    expect([data[12], data[44], data[76]]).toEqual([5, 0, 7]);
    rejectWrite = true;
    expect(frame([4, 1, 7])).toEqual([undefined, undefined, undefined]);
    rejectWrite = false;
    expect(frame([4, 1, 7])).toEqual([1]);
    expect([data[12], data[28]]).toEqual([1, 1]);
    for (const count of [31, 32, 33, 32]) {
      const xs = Array.from({ length: count }, (_, i) => i * 4);
      expect(frame(xs)).toEqual([1]);
      expect(data[12]).toBe(0);
      vp[12] = -4;
      expect(frame(xs)).toEqual([1]);
      expect([data[12], data[28]]).toEqual([4, 4]);
      vp[12] = 0;
    }
    bridge.getMeshLocalAabb = () => undefined;
    expect(frame([4, 1, 7])).toEqual([3]);
    bridge.dispose();
  });

  it('tracks velocity by member ordinal across spatial moves and only advances on submission', () => {
    const { bridge, world, ringEntity, transforms, records } = instanceRing();
    const buffers = new Map<BufferId, Float32Array>();
    let next = 0;
    let writes = 0;
    let reject = false;
    const api: SkinVelBufferApi = {
      createBuffer(desc, bytes) {
        const id = ++next as BufferId;
        if (!bytes) throw new Error('Missing initial upload');
        expect(desc.size).toBe(bytes.byteLength);
        buffers.set(id, new Float32Array(bytes.slice().buffer));
        return ok(id);
      },
      writeBuffer(id, offset, bytes) {
        if (reject)
          return kernelErr('kernel-pass-resource-conflict', 'test', 'writable buffer', 'retry');
        expect(offset).toBe(0);
        buffers.set(id, new Float32Array(bytes.slice().buffer));
        writes++;
        return ok(undefined);
      },
      destroyBuffer(id) {
        expect(buffers.delete(id)).toBe(true);
        return ok(undefined);
      },
    };
    const collect = () => {
      bridge.sync(world).unwrap();
      return bridge.collectVelocityDraws(
        () => ({
          meshId: 1,
          vertexCount: 24,
          indexCount: 36,
          isUint32Index: false,
        }),
        api,
      );
    };
    const frame = (count: number, submit = true) => {
      const draws = collect();
      expect(draws).toHaveLength(1);
      const draw = draws[0];
      if (draw?.instanceBuf === undefined) throw new Error('Missing instance buffer');
      expect(draw.instanceCount).toBe(count);
      const pairs = buffers.get(draw.instanceBuf);
      if (!pairs) throw new Error('Missing instance pairs');
      expect(pairs.length).toBe(count * 32);
      bridge.notifyFrameReceipt(submit ? 'ready' : 'skipped');
      return pairs;
    };
    const set = (count: number, x: number) => {
      transforms[12] = x;
      world.set(ringEntity, Instances, { transforms: transforms.slice(0, count * 16) }).unwrap();
    };
    const first = frame(128);
    expect(first[12]).toBe(23);
    expect(first[28]).toBe(23);
    for (let i = 0; i < 128; i++) {
      expect(first.slice(i * 32, i * 32 + 16)).toEqual(transforms.slice(i * 16, i * 16 + 16));
    }
    frame(128);
    expect(writes).toBe(0);
    set(128, -21);
    expect(frame(128, false)[28]).toBe(23);
    set(128, -20);
    const moved = frame(128);
    expect([moved[12], moved[28]]).toEqual([-20, 23]);
    expect(frame(128)[28]).toBe(-20);
    for (const n of [31, 32, 33, 32]) {
      set(n, n);
      const pairs = frame(n);
      expect([pairs[12], pairs[28]]).toEqual([n, n]);
      expect(buffers.size).toBe(1);
    }
    world
      .set(ringEntity, Transform, { pos: [5, 0, 0], scale: [2, 2, 2], quat: [0, 1, 0, 0] })
      .unwrap();
    const rotated = frame(32);
    expect([rotated[12], rotated[13], rotated[28]]).toEqual([-59, 4, 32]);
    reject = true;
    set(32, 2);
    const fallback = collect();
    expect(fallback).toHaveLength(32);
    expect(fallback[0]?.currModel[12]).toBe(1);
    expect(fallback[0]?.prevModel[12]).toBe(-59);
    expect(buffers.size).toBe(0);
    bridge.notifyFrameReceipt('ready');
    reject = false;
    set(33, 1);
    frame(33);
    set(0, 0);
    expect(collect()).toHaveLength(0);
    expect(records.size).toBe(0);
    bridge.notifyFrameReceipt('ready');
    expect(buffers.size).toBe(0);
    set(33, 4);
    expect(frame(33)[28]).toBe(-3);
    world.removeComponent(ringEntity, Instances).unwrap();
    expect(collect()[0]?.instanceBuf).toBeUndefined();
    bridge.notifyFrameReceipt('ready');
    expect(buffers.size).toBe(0);
    world.addComponent(ringEntity, { component: Instances, data: { transforms } }).unwrap();
    frame(128);
    bridge.dispose();
    expect(buffers.size).toBe(0);
  });

  it('publishes each ordinary caster transform for virtual shadows and restores spatial batches', () => {
    const { bridge, world, worlds, records, batches, ringEntity, transforms, count } =
      instanceRing();
    bridge.sync(world).unwrap();
    expect(records.size).toBe(8);
    bridge.sync(world, { virtualShadowMapEnabled: true }).unwrap();
    expect(records.size).toBe(count);
    expect(batches.size).toBe(0);
    for (let i = 0; i < count; i++) {
      const row = bridge.resolveMemberObjectSlot(ringEntity, 0, i);
      expect(worlds.get(Number(row))).toEqual(transforms.slice(i * 16, i * 16 + 16));
    }
    world.set(ringEntity, Transform, { pos: [2, 0, 0] }).unwrap();
    bridge.sync(world, { virtualShadowMapEnabled: true }).unwrap();
    expect(worlds.get(Number(bridge.resolveMemberObjectSlot(ringEntity)))?.[12]).toBe(25);
    bridge.sync(world).unwrap();
    expect(records.size).toBe(8);
    expect(batches.size).toBe(8);
    bridge.dispose();
  });

  it('sub-chunks wide 360-degree 128-instance rings into 8 tight spatial sectors for frustum culling', () => {
    const { bridge, world, records, batches, count, ringEntity, transforms } = instanceRing();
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

  it('publishes Cluster LOD members independently and retires all spatial batches on mode changes', () => {
    const {
      bridge,
      world,
      records,
      worlds,
      batches,
      ringEntity,
      transforms,
      meshHandle,
      matHandle,
    } = instanceRing();
    const sync = (clusterLodEnabled: boolean) => bridge.sync(world, { clusterLodEnabled }).unwrap();
    const active = () => [...batches.values()].filter((b) => b.instanceCount > 0);
    sync(false);
    expect(active()).toHaveLength(8);
    for (const size of [128, 32, 33, 31, 0, 128]) {
      world.set(ringEntity, Instances, { transforms: transforms.slice(0, size * 16) }).unwrap();
      sync(true);
      expect(records.size).toBe(size);
      expect(active()).toHaveLength(0);
      for (let i = 0; i < size; i++) {
        const slot = bridge.resolveMemberObjectSlot(ringEntity, 0, i);
        expect(worlds.get(Number(slot))).toEqual(transforms.slice(i * 16, (i + 1) * 16));
      }
    }
    world.set(ringEntity, Transform, { pos: [5, 0, 0], scale: [2, 2, 2] }).unwrap();
    sync(true);
    const first = Number(bridge.resolveMemberObjectSlot(ringEntity));
    expect(worlds.get(first)?.slice(12, 15)).toEqual(Float32Array.of(51, 4, 0));
    world
      .set(ringEntity, Transform, {
        pos: [5, 0, 0],
        scale: [2, 2, 2],
        quat: [0, 1, 0, 0],
      })
      .unwrap();
    sync(true);
    expect(worlds.get(first)?.slice(12, 15)).toEqual(Float32Array.of(-41, 4, 0));
    sync(false);
    expect(active()).toHaveLength(8);
    sync(true);
    expect(records.size).toBe(128);
    expect(active()).toHaveLength(0);
    world.removeComponent(ringEntity, Instances).unwrap();
    sync(true);
    expect(records.size).toBe(1);
    world.addComponent(ringEntity, { component: Instances, data: { transforms } }).unwrap();
    sync(true);
    expect(records.size).toBe(128);
    world.despawn(ringEntity).unwrap();
    sync(true);
    expect(records.size).toBe(0);
    const other = testAssets(world).create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const replacement = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: other } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
        { component: Instances, data: { transforms } },
      )
      .unwrap();
    sync(true);
    expect(active()).toHaveLength(8);
    world.set(replacement, MeshFilter, { assetHandle: meshHandle }).unwrap();
    sync(true);
    expect(records.size).toBe(128);
    expect(active()).toHaveLength(0);
    bridge.dispose();
  });

  it('propagates NativeSlab transforms for recycled entities (gen >= 1) and same-frame slot reuse without rowId collision', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const objectByRow = new Map<number, number>();
    const worldByObjectId = new Map<number, Float32Array>();
    const deferred: boolean[] = [];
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
      commitSceneDelta: (
        cb: (w: SceneDeltaWriter) => void,
        options?: { deferCommit?: boolean },
      ) => {
        deferred.push(options?.deferCommit === true);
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
    bridge.sync(world, { deferCommitDelta: true }).unwrap();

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
    bridge.sync(world, { deferCommitDelta: true }).unwrap();

    const recycledRowId = bridge.resolveMemberEntityId(recycled, 0, 0);
    expect(recycledRowId).toBeDefined();
    const recycledObjId = objectByRow.get(recycledRowId as number);
    expect(recycledObjId).toBeDefined();

    // Now move the recycled entity's Transform incrementally and verify NativeSlab updates its GPU world matrix.
    world
      .set(recycled, Transform, { pos: [42, -17, 99], quat: [0, 0, 0, 1], scale: [1, 1, 1] })
      .unwrap();
    bridge.sync(world, { deferCommitDelta: true }).unwrap();

    // Allocations and same-frame identity reuse are committed before slot
    // retirement. Only the subsequent motion may wait for view preparation.
    expect(deferred).toEqual([false, false, true]);

    const updatedWorld = worldByObjectId.get(recycledObjId as number);
    expect(updatedWorld).toBeDefined();
    expect([updatedWorld?.[12], updatedWorld?.[13], updatedWorld?.[14]]).toEqual([42, -17, 99]);
  });

  it('propagates visibility toggles incrementally through Disabled intermediate ancestors without full-world mesh scans', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({})).unwrap();

    const grandparent = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: Visibility, data: { state: V.visible } },
      )
      .unwrap();
    const disabledMid = world
      .spawn(
        { component: ChildOf, data: { parent: grandparent } },
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: Disabled, data: {} },
      )
      .unwrap();
    const grandchild = world
      .spawn(
        { component: ChildOf, data: { parent: disabledMid } },
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    const unrelated = world
      .spawn(
        { component: Transform, data: { pos: [10, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();

    let nextObjId = 1;
    const objIdByRow = new Map<number, number>();
    const noopWriter = {
      setTransforms() {
        return noopWriter;
      },
      setDrawParams() {
        return noopWriter;
      },
      setInstances() {
        return noopWriter;
      },
      setInstancePayloads() {
        return noopWriter;
      },
      slabUpsertNodes() {
        return noopWriter;
      },
      slabFreeSlots() {
        return noopWriter;
      },
      slabSetLocalTrs() {
        return noopWriter;
      },
      slabComputeSkinJoints() {
        return noopWriter;
      },
    };
    const source = {
      namespace: 'vis-disabled-ancestor',
      scopeKey: (k: unknown) => `vis:${String(k)}`,
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 0,
      ensureMesh: () => ok(1),
      ensureMaterial: () => ok(1),
      removeMesh() {},
      removeMaterial() {},
      ensureSampler: () => ok(1),
      ensureTexture: () => ok(1),
      removeTexture() {},
      registerCustomShader: () => ok(1),
      updateMaterialExtraParams: () => true,
      getObjectId: (rid: number) => objIdByRow.get(rid),
      getEntityIdForObjectId: () => undefined,
      syncIncremental: (input: {
        upserts?: Array<{ entityId: number }>;
        removedEntityIds?: number[];
      }) => {
        for (const rid of input.removedEntityIds ?? []) objIdByRow.delete(rid);
        for (const u of input.upserts ?? []) {
          if (!objIdByRow.has(u.entityId)) objIdByRow.set(u.entityId, nextObjId++);
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 0 });
      },
      commitSceneDelta: (fn: (w: typeof noopWriter) => void) => {
        fn(noopWriter);
        return ok(undefined);
      },
      updateSyncMeta() {},
      dispose() {},
    };

    const bridge = new EcsSceneBridge(source as unknown as KernelSceneSource, {
      autoSyncAssets: false,
    });
    try {
      bridge.sync(world).unwrap();
      expect(bridge.lastSyncStats.upserts).toBe(2);
      expect(bridge.getTrackedSubmeshCount(grandchild)).toBe(1);
      expect(bridge.getTrackedSubmeshCount(unrelated)).toBe(1);

      const querySpy = vi.spyOn(world, 'query');
      try {
        world.set(grandparent, Visibility, { state: V.hidden }).unwrap();
        bridge.sync(world).unwrap();
        expect(bridge.lastSyncStats.removed).toBe(1);
        expect(bridge.lastSyncStats.upserts).toBe(0);
        expect(bridge.getTrackedSubmeshCount(grandchild)).toBe(0);
        expect(bridge.getTrackedSubmeshCount(unrelated)).toBe(1);

        const fullMeshScans = querySpy.mock.calls.filter(
          ([desc]) =>
            !('with' in (desc as object)) &&
            Array.isArray((desc as { read?: unknown[] })?.read) &&
            (desc as { read: unknown[] }).read.includes(MeshFilter),
        );
        expect(fullMeshScans).toHaveLength(0);

        world.set(grandparent, Visibility, { state: V.visible }).unwrap();
        bridge.sync(world).unwrap();
        expect(bridge.lastSyncStats.upserts).toBe(1);
        expect(bridge.lastSyncStats.removed).toBe(0);
        expect(bridge.getTrackedSubmeshCount(grandchild)).toBe(1);
      } finally {
        querySpy.mockRestore();
      }
    } finally {
      bridge.dispose();
    }
  });

  it('separates CPU-expanded TransformDelta/ColorDelta/CustomDataDelta, deep-copies customData, validates all rowIds, and demotes moved static rows', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({})).unwrap();

    const baseTransforms = new Float32Array(2 * 16);
    baseTransforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1], 0);
    baseTransforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1], 16);
    const baseColors = new Float32Array([1, 0, 0, 0, 1, 0]);
    const customBuf = new Float32Array([1.5, 2.5, 3.5, 4.5]);
    const cars = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
        {
          component: Instances,
          data: {
            transforms: baseTransforms,
            colors: baseColors,
            numCustomDataFloats: 2,
            customData: customBuf,
          },
        },
      )
      .unwrap();

    let nextObjId = 1;
    let syncIncrementalCalls = 0;
    const objIdByRow = new Map<number, number>();
    const mirroredWorlds = new Map<number, Float32Array>();
    const tintUpdates: Array<{ oid: number; rgba: readonly [number, number, number, number] }> = [];
    const transformDeltas: Array<{ count: number; ids: number[] }> = [];
    const payloadDeltas: Array<readonly { objectId: number; customData?: ArrayLike<number> }[]> =
      [];
    const deferFlags: boolean[] = [];
    const mockWriter = {
      setTransforms(ids: ArrayLike<number>, _mats: Float32Array, count = ids.length) {
        transformDeltas.push({ count, ids: Array.from({ length: count }, (_, i) => ids[i] ?? 0) });
        return mockWriter;
      },
      setDrawParams() {
        return mockWriter;
      },
      setInstances() {
        return mockWriter;
      },
      setInstancePayloads(
        entries: readonly { objectId: number; customData?: ArrayLike<number> }[],
      ) {
        payloadDeltas.push(
          entries.map((e) => ({
            objectId: e.objectId,
            customData: e.customData ? Float32Array.from(e.customData) : undefined,
          })),
        );
        return mockWriter;
      },
      slabUpsertNodes() {
        return mockWriter;
      },
      slabFreeSlots() {
        return mockWriter;
      },
      slabSetLocalTrs() {
        return mockWriter;
      },
      slabComputeSkinJoints() {
        return mockWriter;
      },
    };
    const source = {
      namespace: 'cpu-inst-changeset',
      scopeKey: (k: unknown) => `ci:${String(k)}`,
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 0,
      ensureMesh: () => ok(1),
      ensureMaterial: () => ok(1),
      removeMesh() {},
      removeMaterial() {},
      ensureSampler: () => ok(1),
      ensureTexture: () => ok(1),
      removeTexture() {},
      registerCustomShader: () => ok(1),
      updateMaterialExtraParams: () => true,
      getObjectId: (rid: number) => objIdByRow.get(rid),
      getEntityIdForObjectId: () => undefined,
      mirrorObjectWorld: (oid: number, mat: ArrayLike<number>) => {
        mirroredWorlds.set(oid, Float32Array.from(mat));
      },
      updateRowTint: (oid: number, r: number, g: number, b: number, a: number) => {
        tintUpdates.push({ oid, rgba: [r, g, b, a] });
        return true;
      },
      syncIncremental: (input: {
        upserts?: Array<{ entityId: number }>;
        removedEntityIds?: number[];
      }) => {
        syncIncrementalCalls += 1;
        for (const rid of input.removedEntityIds ?? []) objIdByRow.delete(rid);
        for (const u of input.upserts ?? []) {
          if (!objIdByRow.has(u.entityId)) objIdByRow.set(u.entityId, nextObjId++);
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 0 });
      },
      commitSceneDelta: (
        fn: (w: typeof mockWriter) => void,
        opts?: { readonly deferCommit?: boolean },
      ) => {
        deferFlags.push(opts?.deferCommit === true);
        fn(mockWriter);
        return ok(undefined);
      },
      updateSyncMeta() {},
      dispose() {},
    };

    const bridge = new EcsSceneBridge(source as unknown as KernelSceneSource, {
      autoSyncAssets: false,
    });
    try {
      bridge.sync(world, { preViewTranslation: [100, 0, -50], deferCommitDelta: true }).unwrap();
      expect(bridge.lastSyncStats.upserts).toBe(2);

      // 1. Color-only update MUST NOT emit setTransforms, mirrorObjectWorld, or upserts.
      syncIncrementalCalls = 0;
      tintUpdates.length = 0;
      transformDeltas.length = 0;
      mirroredWorlds.clear();
      deferFlags.length = 0;
      const colorOnly = new Float32Array([0, 0, 1, 0, 1, 0]); // only instance 0 changed color
      world
        .set(cars, Instances, {
          transforms: baseTransforms,
          colors: colorOnly,
          numCustomDataFloats: 2,
          customData: customBuf,
        })
        .unwrap();
      bridge.sync(world, { preViewTranslation: [100, 0, -50], deferCommitDelta: true }).unwrap();
      expect(syncIncrementalCalls).toBe(0);
      expect(bridge.lastSyncStats.upserts).toBe(0);
      expect(bridge.lastSyncStats.dirtyTransforms).toBe(0);
      expect(transformDeltas).toHaveLength(0);
      expect(mirroredWorlds.size).toBe(0);
      expect(tintUpdates).toHaveLength(1);
      expect(tintUpdates[0]?.rgba).toEqual([0, 0, 1, 1]);
      expect(deferFlags).toEqual([false]);

      // 2. Transform-only update on instance 0 flushes ONLY instance 0 with PVT shift and no tint delta.
      tintUpdates.length = 0;
      transformDeltas.length = 0;
      deferFlags.length = 0;
      const moved0 = baseTransforms.slice();
      moved0[12] = 6;
      world
        .set(cars, Instances, {
          transforms: moved0,
          colors: colorOnly,
          numCustomDataFloats: 2,
          customData: customBuf,
        })
        .unwrap();
      bridge.sync(world, { preViewTranslation: [100, 0, -50], deferCommitDelta: true }).unwrap();
      expect(syncIncrementalCalls).toBe(0);
      expect(bridge.lastSyncStats.upserts).toBe(0);
      expect(tintUpdates).toHaveLength(0);
      expect(transformDeltas).toHaveLength(1);
      expect(transformDeltas[0]?.count).toBe(1);
      expect(deferFlags).toEqual([false]);
      const car0Oid = transformDeltas[0]?.ids[0] ?? 0;
      expect(mirroredWorlds.get(car0Oid)?.[12]).toBe(106);
      expect(mirroredWorlds.get(car0Oid)?.[14]).toBe(-50);

      // 3. Handedness flip falls back to full upsert rebuild.
      const mirrored = moved0.slice();
      mirrored[0] = -1;
      world
        .set(cars, Instances, {
          transforms: mirrored,
          colors: colorOnly,
          numCustomDataFloats: 2,
          customData: customBuf,
        })
        .unwrap();
      bridge.sync(world, { preViewTranslation: [100, 0, -50] }).unwrap();
      expect(syncIncrementalCalls).toBe(1);
      expect(bridge.lastSyncStats.upserts).toBe(2);
    } finally {
      bridge.dispose();
    }

    // 4. Direct KernelBridgeRowState + KernelSceneObjects checks:
    //    - customData deep-copy isolation against caller mutation,
    //    - pendingCpuTransforms triggers hasPendingInstances,
    //    - missing non-first (s,c) rowId triggers fallback rebuild,
    //    - moving a static expanded instance clears OBJ_FLAG_STATIC and invalidates static shadow bounds.
    const rows = new KernelBridgeRowState();
    const objects = new KernelSceneObjects();
    const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const initialInst = new Float32Array(2 * 16);
    initialInst.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], 0);
    initialInst.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1], 16);
    const callerCustom = new Float32Array([10, 20, 30, 40]);
    const upserts: KernelStandardRenderObjectInput[] = [];
    rows.emitEntity({
      eNum: 7,
      meshKey: 1,
      matKeys: [1],
      worldMatrix: idMat,
      instanceTransforms: initialInst,
      instanceNumCustomDataFloats: 2,
      instanceCustomData: callerCustom,
      hasInstancesComponent: true,
      supportsScene4Bgl: true,
      hasLodChain: false,
      skin: { skinSlot: 0, useEntityWorld: false },
      castShadow: true,
      receiveShadow: true,
      frustumCulled: true,
      renderLayers: 1,
      lightingChannels: undefined,
      tint: undefined,
      layerValue: 0,
      upserts,
      removed: [],
      onReleaseRow() {},
    });
    // Mutate caller's customData immediately after emitEntity BEFORE flushInstances.
    callerCustom[0] = 999;

    const bounds = { boundsMin: [-1, -1, -1] as const, boundsMax: [1, 1, 1] as const };
    objects.begin();
    for (const u of upserts) {
      objects.update(
        {
          entityId: u.entityId,
          meshKey: u.meshKey,
          materialKey: u.materialKey,
          worldMatrix: u.worldMatrix,
          castShadow: true,
          mobility: 'static',
        },
        1 as never,
        1 as never,
        bounds,
        0x0f,
        2000,
        0,
        false,
      );
    }
    expect(objects.staticShadowCasters).toBe(2);
    expect(objects.dynamicShadowCasters).toBe(0);

    const row0Id = rows.rowIds.get(7, 0, 0) as number;
    const row1Id = rows.rowIds.get(7, 0, 1) as number;
    const obj0Id = objects.getObjectId(row0Id) as number;
    const obj1Id = objects.getObjectId(row1Id) as number;

    const flushedPayloads: Array<{ objectId: number; customData?: ArrayLike<number> }> = [];
    const flushWriter = new RealSceneDeltaWriter();
    flushWriter.reset(1, 1, 0, 0);
    const spyPayloads = vi.spyOn(flushWriter, 'setInstancePayloads').mockImplementation((e) => {
      for (const item of e) {
        flushedPayloads.push({
          objectId: item.objectId,
          customData: item.customData ? Float32Array.from(item.customData) : undefined,
        });
      }
      return flushWriter;
    });
    const rowSource = {
      supportsScene4Bgl: true,
      getObjectId: (rid: number) => objects.getObjectId(rid),
      mirrorObjectWorld: (oid: number, mat: ArrayLike<number>, w?: SceneDeltaWriter) =>
        objects.mirrorWorldByObjectId(oid, mat, w),
      updateRowTint: (
        oid: number,
        r: number,
        g: number,
        b: number,
        a: number,
        w: SceneDeltaWriter,
      ) => objects.updateRowTintByObjectId(oid, r, g, b, a, w),
    };
    rows.flushInstances(rowSource, flushWriter);
    spyPayloads.mockRestore();
    // Retained customData must equal the pre-mutation value [10, 20], NOT 999.
    expect(Array.from(flushedPayloads[0]?.customData ?? [])).toEqual([10, 20]);
    expect(rows.hasPendingInstances).toBe(false);

    // Move ONLY instance 0: pendingCpuTransforms MUST make hasPendingInstances true.
    objects.staticShadowChanges.reset();
    objects.dynamicShadowChanges.reset();
    const movedInst0 = initialInst.slice();
    movedInst0[12] = 9;
    const updatedCustom = new Float32Array([77, 88, 30, 40]);
    const needsRebuild = rows.handleInstanceUpdate(
      7,
      1,
      movedInst0,
      () => undefined,
      { numCustomDataFloats: 2, customData: updatedCustom },
      rowSource,
    );
    expect(needsRebuild).toBe(false);
    expect(rows.hasPendingInstances).toBe(true);
    // Mutate caller's updatedCustom before flush to verify deep copy on update path too.
    updatedCustom[0] = -123;

    const moveWriter = new RealSceneDeltaWriter();
    moveWriter.reset(1, 2, 1, 0);
    const upsertedObjIds: number[] = [];
    const origUpsert = moveWriter.upsertObjects.bind(moveWriter);
    vi.spyOn(moveWriter, 'upsertObjects').mockImplementation((objs) => {
      for (const o of objs) upsertedObjIds.push(o.objectId);
      return origUpsert(objs);
    });
    const flushedCustomAfterMove: number[][] = [];
    vi.spyOn(moveWriter, 'setInstancePayloads').mockImplementation((e) => {
      for (const item of e) {
        if (item.customData) flushedCustomAfterMove.push(Array.from(item.customData));
      }
      return moveWriter;
    });
    const movedCount = rows.flushInstances(rowSource, moveWriter);
    expect(movedCount).toBe(1);
    expect(rows.hasPendingInstances).toBe(false);
    expect(flushedCustomAfterMove[0]).toEqual([77, 88]);

    // Static expanded instance 0 moved -> OBJ_FLAG_STATIC cleared, static shadow invalidated, upsert emitted.
    const row0Rec = objects.getByObjectId(obj0Id);
    const row1Rec = objects.getByObjectId(obj1Id);
    expect((row0Rec?.objFlags ?? 0) & OBJ_FLAG_STATIC).toBe(0);
    expect((row1Rec?.objFlags ?? 0) & OBJ_FLAG_STATIC).toBe(OBJ_FLAG_STATIC);
    expect(objects.staticShadowCasters).toBe(1);
    expect(objects.dynamicShadowCasters).toBe(1);
    expect(objects.staticShadowChanges.hasChanges).toBe(true);
    expect(objects.dynamicShadowChanges.hasChanges).toBe(true);
    expect(upsertedObjIds).toEqual([obj0Id]);
    expect(OP_UPSERT_OBJECTS).toBe(0x01);

    // Missing non-first rowId (instance 1 unregistered while (0,0) is still valid) MUST fall back to full rebuild.
    const missingSecondRowSource = {
      ...rowSource,
      getObjectId: (rid: number) => (rid === row1Id ? undefined : objects.getObjectId(rid)),
    };
    const fallbackRebuild = rows.handleInstanceUpdate(
      7,
      1,
      movedInst0,
      () => undefined,
      undefined,
      missingSecondRowSource,
    );
    expect(fallbackRebuild).toBe(true);
  });

  it('tracks O(M) active-motion velocity with 1-frame settle tail, skipped-entity history clear, teleport reset, and instanced gpuDirty flush (P2-11b)', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const staticMat = assets.create(Materials.standard({ baseColor: [0.6, 0.6, 0.6, 1] })).unwrap();
    const transparentMat = assets
      .create(
        Materials.unlit([0.6, 0.6, 0.6, 0.4], {
          queue: 3000,
          renderState: { depthWriteEnabled: false },
        }),
      )
      .unwrap();
    const reactiveBase = Materials.standard({ baseColor: [0.2, 0.8, 1, 1] });
    const reactiveMat = assets
      .create({
        ...reactiveBase,
        parameters: [
          ...(reactiveBase.parameters ?? []),
          { name: 'reactive', type: 'f32' as const, defaultValue: 0 },
        ],
        values: { ...reactiveBase.values, reactive: 0.75 },
      })
      .unwrap();

    let nextObjId = 1;
    const objByRow = new Map<number, number>();
    const rowByObj = new Map<number, number>();
    const worldByObj = new Map<number, Float32Array>();
    const source = {
      namespace: 'ecs-vel-data',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 0,
      scopeKey: (k: unknown) => k,
      ensureMesh: () => ok(1 as MeshId),
      ensureTexture: () => ok(1),
      ensureMaterial: () => ok(1),
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      setSkinPalette: () => 0,
      getObjectId: (rowId: number) => objByRow.get(rowId),
      getEntityIdForObjectId: (objId: number) => rowByObj.get(objId),
      getObjectCullMode: () => 'back' as const,
      getObjectByObjectId: (objId: number) => {
        const w = worldByObj.get(objId);
        return w ? { world: w, offset: 0 } : undefined;
      },
      mirrorObjectWorld: (objId: number, mat: Float32Array) => {
        worldByObj.set(objId, new Float32Array(mat));
      },
      syncIncremental: (delta: {
        upserts?: readonly { entityId: number; worldMatrix: Float32Array }[];
        removedEntityIds?: readonly number[];
      }) => {
        for (const r of delta.removedEntityIds ?? []) {
          const oid = objByRow.get(r);
          if (oid !== undefined) {
            objByRow.delete(r);
            rowByObj.delete(oid);
            worldByObj.delete(oid);
          }
        }
        for (const u of delta.upserts ?? []) {
          let oid = objByRow.get(u.entityId);
          if (oid === undefined) {
            oid = nextObjId++;
            objByRow.set(u.entityId, oid);
            rowByObj.set(oid, u.entityId);
          }
          worldByObj.set(oid, new Float32Array(u.worldMatrix));
        }
        return ok({ hasTransparent: false, skinnedObjectCount: 0 });
      },
      commitSceneDelta: (build: (writer: SceneDeltaWriter) => void) => {
        build({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          slabSetViewOrigin() {},
          setInstances() {},
          setInstancePayloads() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(undefined);
      },
      dispose: () => {},
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge(source, { autoPropagateTransforms: false });
    try {
      const staticEnt = world
        .spawn(
          { component: Transform, data: { pos: [10, 0, -5] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [staticMat] } },
        )
        .unwrap();
      const parent = world.spawn({ component: Transform, data: { pos: [0, 0, -5] } }).unwrap();
      const child = world
        .spawn(
          { component: Transform, data: { pos: [1, 0, 0] } },
          { component: ChildOf, data: { parent } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [staticMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [-5, 0, -5] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [reactiveMat] } },
        )
        .unwrap();
      const instTransforms = new Float32Array(34 * 16);
      for (let i = 0; i < 34; i++) {
        instTransforms[i * 16] = 1;
        instTransforms[i * 16 + 5] = 1;
        instTransforms[i * 16 + 10] = 1;
        instTransforms[i * 16 + 15] = 1;
        instTransforms[i * 16 + 12] = i * 2;
      }
      const instEnt = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -12] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [staticMat] } },
          { component: Instances, data: { transforms: instTransforms } },
        )
        .unwrap();

      let meshRecCalls = 0;
      const getMeshRec = () => {
        meshRecCalls++;
        return { meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false };
      };
      let nextBuf = 1;
      let createdBufs = 0;
      let writtenBufs = 0;
      let lastInstPairs = new Float32Array(0);
      const velApi: SkinVelBufferApi = {
        createBuffer: (_desc, bytes) => {
          createdBufs++;
          if (bytes) lastInstPairs = new Float32Array(bytes.slice().buffer);
          return ok(nextBuf++ as BufferId);
        },
        writeBuffer: (_buf, _off, bytes) => {
          writtenBufs++;
          lastInstPairs = new Float32Array(bytes.slice().buffer);
          return ok(undefined);
        },
        destroyBuffer: () => ok(undefined),
      };
      const collect = (movingOnly: boolean, receipt: 'ready' | 'failed' = 'ready') => {
        bridge.sync(world).unwrap();
        const draws = bridge.collectVelocityDraws(
          getMeshRec,
          velApi,
          true,
          false,
          false,
          false,
          undefined,
          false,
          undefined,
          movingOnly,
        );
        bridge.notifyFrameReceipt(receipt);
        return draws;
      };

      // Frame 1 (spawn): seeds history; movingOnly emits only reactive draw and creates 0 instance buffers.
      const f1 = collect(true);
      expect(f1).toHaveLength(1);
      expect(f1[0]?.reactive).toBeCloseTo(0.75, 5);
      expect(createdBufs).toBe(0);

      // Frame 2 (steady): O(M) only visits the alwaysActive reactive entity (1 meshRecCall).
      meshRecCalls = 0;
      expect(collect(true)).toHaveLength(1);
      expect(meshRecCalls).toBe(1);

      // Frame 3: move parent (child inherits move via slab), fail submit, retry -> exact [1 -> 6].
      world.set(parent, Transform, { pos: [5, 0, -5] }).unwrap();
      const f3Rejected = collect(true, 'failed');
      const childRejected = f3Rejected.find((d) => d.writeVelocity);
      expect(childRejected?.prevModel[12]).toBe(1);
      expect(childRejected?.currModel[12]).toBe(6);

      const f3Retry = collect(true, 'ready');
      const childRetry = f3Retry.find((d) => d.writeVelocity);
      expect(childRetry?.prevModel[12]).toBe(1);
      expect(childRetry?.currModel[12]).toBe(6);

      // Frame 4 (stop-frame t+1): child emits exact 1 settle frame of zero motion [6 -> 6, writeVelocity=true].
      const f4Settle = collect(true);
      const childSettle = f4Settle.find((d) => d.writeVelocity);
      expect(childSettle?.prevModel[12]).toBe(6);
      expect(childSettle?.currModel[12]).toBe(6);

      // Frame 5 (steady t+2): child exited active set -> only reactive entity visited (1 meshRecCall).
      meshRecCalls = 0;
      const f5Steady = collect(true);
      expect(f5Steady.filter((d) => d.writeVelocity)).toEqual([]);
      expect(f5Steady).toHaveLength(1);
      expect(meshRecCalls).toBe(1);

      // Frame 6 -> 8: move staticEnt while transparent (shouldSkipEntity), then restore opaque -> NO spike!
      world.set(staticEnt, Transform, { pos: [14, 0, -5] }).unwrap();
      const f6Move = collect(true);
      expect(f6Move.find((d) => d.writeVelocity)?.prevModel[12]).toBe(10);
      expect(f6Move.find((d) => d.writeVelocity)?.currModel[12]).toBe(14);

      world.set(staticEnt, MeshRenderer, { materials: [transparentMat] }).unwrap();
      world.set(staticEnt, Transform, { pos: [40, 0, -5] }).unwrap();
      expect(collect(true).filter((d) => d.writeVelocity)).toEqual([]);

      world.set(staticEnt, MeshRenderer, { materials: [staticMat] }).unwrap();
      world.set(staticEnt, Transform, { pos: [50, 0, -5] }).unwrap();
      const f8Reenter = collect(true);
      expect(f8Reenter.filter((d) => d.writeVelocity)).toEqual([]);

      // Also verify Visibility hidden -> move -> visible does NOT emit a stale velocity spike.
      world.set(staticEnt, Transform, { pos: [55, 0, -5] }).unwrap();
      expect(collect(true).find((d) => d.writeVelocity)?.prevModel[12]).toBe(50);
      world.addComponent(staticEnt, { component: Visibility, data: { state: V.hidden } }).unwrap();
      world.set(staticEnt, Transform, { pos: [90, 0, -5] }).unwrap();
      expect(collect(true).filter((d) => d.writeVelocity)).toEqual([]);
      world.set(staticEnt, Visibility, { state: V.visible }).unwrap();
      expect(collect(true).filter((d) => d.writeVelocity)).toEqual([]);

      // Teleport staticEnt 90 -> 200 -> NO false velocity spike.
      bridge.markEntityTeleported(staticEnt);
      world.set(staticEnt, Transform, { pos: [200, 0, -5] }).unwrap();
      expect(collect(true).filter((d) => d.writeVelocity)).toEqual([]);

      // Move instanced entity -> creates GPU buffer (curr=9, prev=0); stop frame flushes (9, 9) settle draw;
      // following frame exits active set cleanly with 0 writes.
      const movedInst = instTransforms.slice();
      movedInst[12] = 9;
      world.set(instEnt, Instances, { transforms: movedInst }).unwrap();
      const fInstMove = collect(true);
      expect(fInstMove.find((d) => d.instanceBuf !== undefined)?.writeVelocity).toBe(true);
      expect(createdBufs).toBe(1);
      expect([lastInstPairs[12], lastInstPairs[28]]).toEqual([9, 0]);

      writtenBufs = 0;
      const fInstSettle = collect(true);
      expect(fInstSettle.find((d) => d.instanceBuf !== undefined)?.writeVelocity).toBe(true);
      expect(writtenBufs).toBe(1);
      expect([lastInstPairs[12], lastInstPairs[28]]).toEqual([9, 9]);

      writtenBufs = 0;
      meshRecCalls = 0;
      expect(collect(true).filter((d) => d.writeVelocity)).toEqual([]);
      expect(writtenBufs).toBe(0);
      expect(meshRecCalls).toBe(1);

      expect(Number(child)).toBeGreaterThan(0);
    } finally {
      bridge.dispose();
    }
  });

  it('checks actual transform authority in readJointWorld: pure GlobalTransform joints ignore stale identity slab slots while Transform slab joints stay zero-copy', () => {
    const createMockSkinScene = () => {
      const objIdByRow = new Map<number, number>();
      let nextObjId = 1;
      let nextSkinOff = 0;
      const noopWriter = {
        setTransforms() {
          return noopWriter;
        },
        setTransformSlab() {
          return noopWriter;
        },
        setDrawParams() {
          return noopWriter;
        },
        setInstances() {
          return noopWriter;
        },
        setInstancePayloads() {
          return noopWriter;
        },
        slabUpsertNodes() {
          return noopWriter;
        },
        slabFreeSlots() {
          return noopWriter;
        },
        slabSetLocalTrs() {
          return noopWriter;
        },
        slabComputeSkinJoints() {
          return noopWriter;
        },
        slabSetViewOrigin() {
          return noopWriter;
        },
      };
      const uploadedPalettes = new Map<number, Float32Array>();
      let nextBuf = 1;
      const velApi: SkinVelBufferApi = {
        createBuffer: () => ok(nextBuf++ as BufferId),
        writeBuffer: (buf, _off, bytes) => {
          uploadedPalettes.set(
            Number(buf),
            new Float32Array(
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            ),
          );
          return ok(undefined);
        },
        destroyBuffer: () => ok(undefined),
      };
      const source = {
        namespace: 'joint-auth',
        scopeKey: (k: unknown) => `joint-auth:${String(k)}`,
        supportsScene4Bgl: true,
        hasTransparent: false,
        skinnedObjectCount: 1,
        allocateSkinRange: (jc: number) => {
          const off = nextSkinOff;
          nextSkinOff += jc;
          return off;
        },
        releaseSkinRange() {},
        ensureMesh: () => ok(1),
        ensureMaterial: () => ok(1),
        removeMesh() {},
        removeMaterial() {},
        ensureSampler: () => ok(1),
        ensureTexture: () => ok(1),
        removeTexture() {},
        registerCustomShader: () => ok(1),
        updateMaterialExtraParams: () => true,
        getObjectCullMode: () => 'none',
        getObjectId: (rid: number) => objIdByRow.get(rid),
        getEntityIdForObjectId: (oid: number) => {
          for (const [rid, id] of objIdByRow) if (id === oid) return rid;
          return undefined;
        },
        getObjectByObjectId: () => ({
          world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          offset: 0,
        }),
        mirrorObjectWorld() {},
        updateRowTint: () => false,
        setSkinPalette: () => 1,
        syncIncremental: (input: { upserts?: Array<{ entityId: number }> }) => {
          for (const u of input.upserts ?? []) {
            if (!objIdByRow.has(u.entityId)) objIdByRow.set(u.entityId, nextObjId++);
          }
          return ok({ hasTransparent: false, skinnedObjectCount: 1 });
        },
        commitSceneDelta: (fn: (w: typeof noopWriter) => void) => {
          fn(noopWriter);
          return ok(undefined);
        },
        updateSyncMeta() {},
        dispose() {},
      } as unknown as KernelSceneSource;
      return { source, velApi, uploadedPalettes };
    };

    const rec = () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false });
    const ibms = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0,
      1,
    ]);

    // Case A: Pure GlobalTransform root joint j0 (NO Transform) + Transform child j1,
    // with a slab slot explicitly allocated for j0 (which holds identity in slabs.globalTransforms).
    {
      const world = new World();
      const assets = testAssets(world);
      const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
      const matHandle = assets.create(Materials.standard({})).unwrap();
      const skelHandle = assets
        .create({
          kind: 'skeleton',
          id: 'gt-joint-skel',
          jointCount: 2,
          inverseBindMatrices: ibms,
        } as never)
        .unwrap();
      const j0Mat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 2, 3, 1]);
      const j0 = world.spawn({ component: GlobalTransform, data: { world: j0Mat } }).unwrap();
      const j1 = world
        .spawn(
          { component: ChildOf, data: { parent: j0 } },
          { component: Transform, data: { pos: [4, 0, 0] } },
        )
        .unwrap();
      // Another child with MeshFilter forces ensureSlabChain to allocate an identity slab slot for j0.
      world
        .spawn(
          { component: ChildOf, data: { parent: j0 } },
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      const actor = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
          { component: Skin, data: { skeleton: skelHandle, joints: [j0, j1] } },
        )
        .unwrap();

      const { source, velApi, uploadedPalettes } = createMockSkinScene();
      const bridge = new EcsSceneBridge(source, {
        autoSyncAssets: false,
        autoPropagateTransforms: false,
      });
      try {
        bridge.sync(world).unwrap();
        const slabs = getWorldNativeSlabs(world);
        // Confirm j0 actually has an identity slab slot allocated in EcsNativeSlabSet!
        const j0Slot = slabs?.slotOfEntity(Number(j0));
        expect(j0Slot).toBeDefined();
        expect(slabs?.globalTransforms.view(j0Slot as number)[12]).toBe(0);

        const draws = bridge.collectVelocityDraws(
          rec,
          velApi,
          true,
          false,
          false,
          false,
          undefined,
          false,
          undefined,
          false,
        );
        bridge.notifyFrameReceipt('ready');
        const skinDraw = draws.find((d) => d.currJointsBuf !== undefined);
        expect(skinDraw).toBeDefined();
        const pal = uploadedPalettes.get(Number(skinDraw?.currJointsBuf));
        // Must read true GlobalTransform [7, 2, 3] for j0 and [11, 2, 3] for j1, NOT identity 0!
        expect(pal?.[12]).toBe(7);
        expect(pal?.[13]).toBe(2);
        expect(pal?.[14]).toBe(3);
        expect(pal?.[28]).toBe(11);
        expect(actor).not.toBe(j0);
      } finally {
        bridge.dispose();
      }
    }

    // Case B: Pure Transform-driven slab skeleton reads zero-copy from EcsNativeSlabSet
    // without calling world.get(j*, GlobalTransform).
    {
      const world = new World();
      const assets = testAssets(world);
      const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
      const matHandle = assets.create(Materials.standard({})).unwrap();
      const skelHandle = assets
        .create({
          kind: 'skeleton',
          id: 'slab-joint-skel',
          jointCount: 2,
          inverseBindMatrices: ibms,
        } as never)
        .unwrap();
      const j0 = world.spawn({ component: Transform, data: { pos: [1, 2, 3] } }).unwrap();
      const j1 = world
        .spawn(
          { component: ChildOf, data: { parent: j0 } },
          { component: Transform, data: { pos: [4, 0, 0] } },
        )
        .unwrap();
      const actor = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
          { component: Skin, data: { skeleton: skelHandle, joints: [j0, j1] } },
        )
        .unwrap();

      const { source, velApi, uploadedPalettes } = createMockSkinScene();
      const bridge = new EcsSceneBridge(source, { autoSyncAssets: false });
      try {
        propagateTransforms(world).unwrap();
        bridge.sync(world).unwrap();
        bridge.collectVelocityDraws(
          rec,
          velApi,
          true,
          false,
          false,
          false,
          undefined,
          false,
          undefined,
          true,
        );
        bridge.notifyFrameReceipt('ready');

        world.set(j0, Transform, { pos: [7, 2, 3] }).unwrap();
        propagateTransforms(world).unwrap();
        bridge.sync(world).unwrap();
        const getSpy = vi.spyOn(world, 'get');
        try {
          const draws = bridge.collectVelocityDraws(
            rec,
            velApi,
            true,
            false,
            false,
            false,
            undefined,
            false,
            undefined,
            true,
          );
          bridge.notifyFrameReceipt('ready');
          expect(draws).toHaveLength(1);
          const currPal = uploadedPalettes.get(Number(draws[0]?.currJointsBuf));
          expect(currPal?.[12]).toBe(7);
          expect(currPal?.[28]).toBe(11);
          const gtCalls = getSpy.mock.calls.filter(
            ([e, c]) => (e === j0 || e === j1) && c === GlobalTransform,
          );
          expect(gtCalls).toHaveLength(0);
        } finally {
          getSpy.mockRestore();
        }
        expect(actor).not.toBe(j0);
      } finally {
        bridge.dispose();
      }
    }
  });

  it('forwards outputDepthTextureId and aligns host/graph velocity pass policy', () => {
    expect(
      resolveVelocityPassPlan({
        deferredGbufferEnabled: true,
        forwardPath: false,
        hasExternalDepthTarget: true,
      }).useAfterBasePassReadOnly,
    ).toBe(false);

    const frame = buildCompositeFrameInputFromHost({
      options: {
        width: 128,
        height: 128,
        renderPath: 'deferred',
        outputDepthTextureId: 77 as never,
      },
      view: {
        camera: { viewProj: new Float32Array(16), position: [0, 0, 0] },
        lights: [],
      } as never,
      cam: { viewProj: new Float32Array(16), position: [0, 0, 0] } as never,
      lights: [],
      skylight: undefined,
      envBinding: {},
      outPolicy: {},
      isComp: false,
      isDirect: false,
      visActive: false,
      mrtGBuffer: false,
      gbufNorm: 'world',
      renderScale: 1,
      frameNumber: 1,
      forceShadow: false,
      aerial: false,
      wantsVisibleSurface: false,
      visibleSurface: undefined,
      occlusionCandidates: [],
      occlusionIndirect: undefined,
      stencilRef: undefined,
      forwardSsaoScale: undefined,
      extraCompositeFields: undefined,
      preOpaqueAoConfig: undefined,
      water: {
        hasWaterSlw: false,
        waterUnderwater: false,
        hasSingleLayerMedium: false,
      } as never,
    });
    expect(frame.outputDepthTextureId).toBe(77);
  });
});
