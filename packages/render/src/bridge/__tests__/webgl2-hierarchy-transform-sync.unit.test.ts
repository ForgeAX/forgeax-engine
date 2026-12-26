import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  type KernelSceneSource,
  type KernelStandardRenderObjectInput,
  ok,
} from '@forgeax/engine-render-kernel';
import { ChildOf, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../__tests__/helpers/runtime-assets.js';
import { MeshFilter, MeshRenderer } from '../../components/index.js';
import { Materials } from '../../index.js';
import { EcsSceneBridge } from '../ecs-scene-bridge.js';

function createMockSource(supportsScene4Bgl: boolean) {
  const upsertsBySync: KernelStandardRenderObjectInput[][] = [];
  const source = {
    namespace: 'ecs',
    disposed: false,
    supportsScene4Bgl,
    hasTransparent: false,
    skinnedObjectCount: 0,
    recoveryRevision: 0,
    getObjectId: () => undefined,
    getObjectByObjectId: () => undefined,
    syncIncremental(input: { readonly upserts?: readonly KernelStandardRenderObjectInput[] }) {
      upsertsBySync.push([...(input.upserts ?? [])]);
      return ok({ hasTransparent: false, skinnedObjectCount: 0 });
    },
    ...(supportsScene4Bgl
      ? {
          commitSceneDelta(fn: (writer: Record<string, () => void>) => void) {
            fn({
              slabUpsertNodes() {},
              slabFreeSlots() {},
              slabSetLocalTrs() {},
              slabComputeSkinJoints() {},
              setInstances() {},
              upsertObjects() {},
            });
            return ok(true);
          },
        }
      : {}),
    setSkinPalette() {},
    dispose() {},
  } as unknown as KernelSceneSource;
  return { source, upsertsBySync };
}

describe('EcsSceneBridge WebGL2 hierarchical transform sync', () => {
  it('re-emits moved descendants across multi-level hierarchies, reparenting, and detach on !supportsScene4Bgl without touching static subtrees', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const grandparent = world
      .spawn({
        component: Transform,
        data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    const parent = world
      .spawn(
        { component: ChildOf, data: { parent: grandparent } },
        { component: Transform, data: { pos: [2, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      )
      .unwrap();
    const child = world
      .spawn(
        { component: ChildOf, data: { parent } },
        { component: Transform, data: { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();

    const otherParent = world
      .spawn({
        component: Transform,
        data: { pos: [100, 0, 50], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    const staticRoot = world
      .spawn({
        component: Transform,
        data: { pos: [-50, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    const staticChild = world
      .spawn(
        { component: ChildOf, data: { parent: staticRoot } },
        { component: Transform, data: { pos: [0, 3, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    expect(child).toBeDefined();
    expect(staticChild).toBeDefined();

    const { source, upsertsBySync } = createMockSource(false);
    const bridge = new EcsSceneBridge(source, {
      autoSyncAssets: false,
      autoPropagateTransforms: false,
      resolveMeshKey: () => 'mesh:boat',
      resolveMaterialKey: () => 'mat:boat',
    });

    // Initial sync: emits both children.
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[0]?.length).toBe(2);

    // Steady frame: no motion -> 0 upserts.
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[1]?.length).toBe(0);

    // Move grandparent only: child moves to (12, 1, -8); staticChild is untouched.
    world
      .set(grandparent, Transform, { pos: [10, 0, -8], quat: [0, 0, 0, 1], scale: [1, 1, 1] })
      .unwrap();
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[2]?.length).toBe(1);
    expect(upsertsBySync[2]?.[0]?.worldMatrix[12]).toBeCloseTo(12);
    expect(upsertsBySync[2]?.[0]?.worldMatrix[13]).toBeCloseTo(1);
    expect(upsertsBySync[2]?.[0]?.worldMatrix[14]).toBeCloseTo(-8);

    // Move parent on the same frame an unrelated entity spawns (structChanged = true).
    world
      .spawn({
        component: Transform,
        data: { pos: [99, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    world
      .set(parent, Transform, { pos: [5, 0, -2], quat: [0, 0, 0, 1], scale: [1, 1, 1] })
      .unwrap();
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[3]?.length).toBe(1);
    expect(upsertsBySync[3]?.[0]?.worldMatrix[12]).toBeCloseTo(15);
    expect(upsertsBySync[3]?.[0]?.worldMatrix[13]).toBeCloseTo(1);
    expect(upsertsBySync[3]?.[0]?.worldMatrix[14]).toBeCloseTo(-10);

    // Reparent child to otherParent at (100, 0, 50) without editing child's local Transform.
    world.set(child, ChildOf, { parent: otherParent }).unwrap();
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[4]?.length).toBe(1);
    expect(upsertsBySync[4]?.[0]?.worldMatrix[12]).toBeCloseTo(100);
    expect(upsertsBySync[4]?.[0]?.worldMatrix[13]).toBeCloseTo(1);
    expect(upsertsBySync[4]?.[0]?.worldMatrix[14]).toBeCloseTo(50);

    // Detach child from hierarchy: reverts to local (0, 1, 0).
    world.removeComponent(child, ChildOf).unwrap();
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync[5]?.length).toBe(1);
    expect(upsertsBySync[5]?.[0]?.worldMatrix[12]).toBeCloseTo(0);
    expect(upsertsBySync[5]?.[0]?.worldMatrix[13]).toBeCloseTo(1);
    expect(upsertsBySync[5]?.[0]?.worldMatrix[14]).toBeCloseTo(0);
  });

  it('keeps supportsScene4Bgl on the slab delta path without full incremental upserts on parent motion', () => {
    const world = new World();
    const assets = testAssets(world);
    const meshHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const root = world
      .spawn({
        component: Transform,
        data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    world
      .spawn(
        { component: ChildOf, data: { parent: root } },
        { component: Transform, data: { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();

    const { source, upsertsBySync } = createMockSource(true);
    const bridge = new EcsSceneBridge(source, {
      autoSyncAssets: false,
      autoPropagateTransforms: false,
      resolveMeshKey: () => 'mesh:boat',
      resolveMaterialKey: () => 'mat:boat',
    });

    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync).toHaveLength(1);

    // Moving root on 4BGL must flush via commitSceneDelta without extra syncIncremental upserts.
    world.set(root, Transform, { pos: [12, 0, -8], quat: [0, 0, 0, 1], scale: [1, 1, 1] }).unwrap();
    propagateTransforms(world);
    expect(bridge.sync(world).ok).toBe(true);
    expect(upsertsBySync).toHaveLength(1);
  });
});
