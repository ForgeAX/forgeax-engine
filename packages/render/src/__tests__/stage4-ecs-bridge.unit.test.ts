import { describe, expect, it } from 'vitest';
import {
  createBuiltinCloudFeatureSyncer,
  createBuiltinWaterFeatureSyncer,
  EcsSceneBridge,
} from '../bridge/index.js';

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
            flushedIds.push(ids[i]);
            flushedX.push(mats[i * 16 + 12]);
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
});
