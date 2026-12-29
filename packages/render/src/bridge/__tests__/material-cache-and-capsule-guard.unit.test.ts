import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import { CapsuleShadow, MeshFilter, MeshRenderer } from '../../components/index.js';
import { Materials } from '../../index.js';
import { MaterialRevisionCache } from '../asset-bridge.js';
import { EcsSceneBridge } from '../ecs-scene-bridge.js';

function createWorldWithRegistry() {
  const world = new World();
  const assets = new AssetRegistry();
  world.bindAssets(assets).unwrap();
  return { world, assets };
}

describe('MaterialRevisionCache authoritative revision and retainHandles invariants', () => {
  it('always consults registry.revision including prototype overrides and invalidates on replace', () => {
    const { world, assets } = createWorldWithRegistry();
    const cache = new MaterialRevisionCache();
    const mat = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const first = cache.read(world, mat);
    expect(first).toBeDefined();
    const firstRev = first?.revision;

    const protoSpy = vi.spyOn(AssetRegistry.prototype, 'revision');
    const hit = cache.read(world, mat);
    expect(hit).toBe(first);
    expect(protoSpy).toHaveBeenCalledTimes(1);

    assets.replace(mat, Materials.standard({ baseColor: [0, 1, 0, 1] })).unwrap();
    const refreshed = cache.read(world, mat);
    expect(refreshed).toBeDefined();
    expect(refreshed).not.toBe(first);
    expect(refreshed?.revision).toBeGreaterThan(firstRev ?? -1);
    expect(protoSpy).toHaveBeenCalledTimes(3);

    protoSpy.mockRestore();
    assets.dispose();
  });

  it('collects unique subsurface profiles and retains handles across empty, small, large arrays and Sets', () => {
    const { world, assets } = createWorldWithRegistry();
    const cache = new MaterialRevisionCache();
    const mats: number[] = [];
    for (let i = 0; i < 20; i++) {
      const h = assets.create(Materials.standard({ baseColor: [i * 0.04, 0.5, 0.5, 1] })).unwrap();
      cache.read(world, h);
      mats.push(Number(h));
    }
    expect(cache.size).toBe(20);
    expect(cache.collectSubsurfaceProfiles(world, mats)).toEqual([]);

    cache.retainHandles(mats.slice(0, 18));
    expect(cache.size).toBe(18);

    cache.retainHandles(mats.slice(0, 4));
    expect(cache.size).toBe(4);

    cache.retainHandles(new Set(mats.slice(0, 2)));
    expect(cache.size).toBe(2);

    cache.retainHandles([]);
    expect(cache.size).toBe(0);

    assets.dispose();
  });
});

describe('EcsSceneBridge capsule shadow lifecycle', () => {
  it('tracks add, removal of the last CapsuleShadow entity, and subsequent frames via tracker.sync', () => {
    const { world, assets } = createWorldWithRegistry();
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const mat = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const e = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    const source = new KernelSceneSource('ecs', {
      supportsScene4Bgl: false,
      bumpShadowCastersRevision() {},
      unregisterSceneSource() {},
      collectFallbackDrawForObject(obj: { worldMatrix: Float32Array }) {
        return { meshId: 1, worldMatrix: obj.worldMatrix, transparent: false };
      },
    } as unknown as ConstructorParameters<typeof KernelSceneSource>[1]);
    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    const tracker = (
      bridge as unknown as { capsuleTracker: { sync: (...a: unknown[]) => unknown } }
    ).capsuleTracker;
    const syncSpy = vi.spyOn(tracker, 'sync');

    propagateTransforms(world).unwrap();
    bridge.sync(world).unwrap();
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(bridge.getCapsuleShadowState().requested).toBe(0);

    world.addComponent(e, { component: CapsuleShadow, data: {} }).unwrap();
    bridge.sync(world).unwrap();
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(bridge.getCapsuleShadowState().requested).toBe(1);

    world.removeComponent(e, CapsuleShadow).unwrap();
    bridge.sync(world).unwrap();
    expect(syncSpy).toHaveBeenCalledTimes(3);
    expect(bridge.getCapsuleShadowState().requested).toBe(0);

    bridge.dispose();
    assets.dispose();
  });
});
