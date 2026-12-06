// 10,000-entity continuous rotating partial-dirty performance and zero-full-scan contract test
// for `EcsSceneSource` (Unity SRP boundary: O(dirty) TS incremental sync, zero O(N) per-frame scan).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type Entity, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
  KernelSceneSourceSyncMeta,
  KernelStandardMeshInput,
  KernelSurfaceMaterialInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { EcsSceneSource } from '../ecs-scene-source';

interface StubCommitRecord {
  readonly upserts: number;
  readonly dirtyTransforms: number;
  readonly removed: number;
}

function createStubSceneSource(): {
  readonly source: KernelSceneSource;
  readonly commits: StubCommitRecord[];
} {
  const commits: StubCommitRecord[] = [];
  const meshes = new Set<string | number>();
  const materials = new Set<string | number>();

  const source = {
    namespace: 'ecs-10k-bench',
    hasMesh: (key: string | number) => meshes.has(key),
    ensureMesh: (input: KernelStandardMeshInput) => {
      meshes.add(input.key);
      return ok(1 as never);
    },
    hasMaterial: (key: string | number) => materials.has(key),
    ensureMaterial: (input: KernelSurfaceMaterialInput) => {
      materials.add(input.key);
      return ok(1 as never);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      const upserts = input.upserts?.length ?? 0;
      const dirtyTransforms = input.dirtyTransformCount ?? 0;
      const removed = input.removedEntityIds?.length ?? 0;
      commits.push({ upserts, dirtyTransforms, removed });
      const meta: KernelSceneSourceSyncMeta = {
        upserted: upserts,
        removed,
        dirtyTransforms,
        skipped: false,
      };
      return ok(meta);
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;

  return { source, commits };
}

describe('EcsSceneSource 10k-entity incremental O(dirty) performance contract', () => {
  it('maintains zero full-scan O(dirty) sync across 10,000 entities with 100 rotating dirty entities/frame', () => {
    const TOTAL = 10_000;
    const DIRTY_PER_FRAME = 100;
    const STEADY_FRAMES = 30;

    const worldAssets = new AssetRegistry();
    const world = new World({ assets: worldAssets });
    const meshHandle = worldAssets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const matHandle = worldAssets
      .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1], roughness: 0.5 }))
      .unwrap();

    const entities: Entity[] = [];
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    for (let i = 0; i < TOTAL; i++) {
      const m = new Float32Array(identity);
      m[12] = (i % 100) * 2.0;
      m[14] = Math.floor(i / 100) * 2.0;
      const e = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([m[12] ?? 0, 0, m[14] ?? 0]) } },
          { component: GlobalTransform, data: { world: m } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      entities.push(e);
    }

    const { source } = createStubSceneSource();
    const ecsSource = new EcsSceneSource(source);

    // Frame 0: initial full population of all 10,000 entities
    ecsSource.sync(world).unwrap();
    const warm = ecsSource.lastSyncStats;
    expect(warm.fullScan).toBe(true);
    expect(warm.upserts).toBe(TOTAL);
    expect(warm.removed).toBe(0);

    // Steady-state 30 frames: rotate 100 dirty transforms per frame (1% partial change)
    const frameTimesMs: number[] = [];
    const scratchMat = new Float32Array(identity);
    for (let frame = 0; frame < STEADY_FRAMES; frame++) {
      const startIdx = (frame * DIRTY_PER_FRAME) % TOTAL;
      for (let k = 0; k < DIRTY_PER_FRAME; k++) {
        const idx = (startIdx + k) % TOTAL;
        const entity = entities[idx] as Entity;
        scratchMat[12] = (idx % 100) * 2.0;
        scratchMat[13] = Math.sin(frame * 0.1 + k) * 2.0;
        scratchMat[14] = Math.floor(idx / 100) * 2.0;
        world.set(entity, GlobalTransform, { world: scratchMat }).unwrap();
      }
      const t0 = performance.now();
      ecsSource.sync(world).unwrap();
      const dt = performance.now() - t0;
      frameTimesMs.push(dt);
      const stats = ecsSource.lastSyncStats;

      expect(stats.fullScan).toBe(false);
      expect(stats.upserts).toBe(0);
      expect(stats.dirtyTransforms).toBe(DIRTY_PER_FRAME);
      expect(stats.removed).toBe(0);
    }

    const meanMs = frameTimesMs.reduce((a, b) => a + b, 0) / frameTimesMs.length;
    // Steady-state 100/10,000 incremental sync must stay well under 5ms/frame even in unoptimized test mode.
    expect(meanMs).toBeLessThan(5.0);

    // Mid-stream structural mutation: despawn 50 + spawn 25, then return to steady-state O(dirty)
    for (let i = 0; i < 50; i++) {
      world.despawn(entities[i] as Entity);
    }
    for (let i = 0; i < 25; i++) {
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([i, 5, 0]) } },
          { component: GlobalTransform, data: { world: new Float32Array(identity) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
    }

    ecsSource.sync(world).unwrap();
    const structStats = ecsSource.lastSyncStats;
    expect(structStats.removed).toBe(50);
    expect(structStats.upserts).toBe(25);

    // Next frame with 10 mutated transforms returns immediately to incremental non-full-scan mode!
    for (let k = 100; k < 110; k++) {
      scratchMat[13] = 3.0;
      world.set(entities[k] as Entity, GlobalTransform, { world: scratchMat }).unwrap();
    }
    ecsSource.sync(world).unwrap();
    const postStruct = ecsSource.lastSyncStats;
    expect(postStruct.fullScan).toBe(false);
    expect(postStruct.upserts).toBe(0);
    expect(postStruct.dirtyTransforms).toBe(10);
    expect(postStruct.removed).toBe(0);

    ecsSource.dispose();
  });
});
