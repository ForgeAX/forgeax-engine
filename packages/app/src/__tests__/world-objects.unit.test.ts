import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { SceneInstance } from '@forgeax/engine-render';
import { defaultAssetDecoderContributions } from '@forgeax/engine-runtime';
import { ChildOf, Children, GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetKind, SceneAsset, WorldAsset, WorldAssetCell } from '@forgeax/engine-types';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { WorldObject, WorldObjects } from '../streaming/world-objects';

const CRATES = 'objects-of-cell-a';

function cell(id: string, x: number, objects?: string): WorldAssetCell {
  return {
    id,
    scene: `static-${id}`,
    ...(objects === undefined ? {} : { objects }),
    bounds: [x, 0, 0, x + 10, 5, 10],
    layer: 0,
    assets: [],
    entities: 1,
  };
}

/** Two detail cells side by side; the first authors one crate. */
const WORLD: WorldAsset = {
  kind: 'world',
  version: 1,
  cellSize: 10,
  layers: [{ name: 'detail', activeRadius: 20, preparedRadius: 30, hysteresis: 0 }],
  cells: [cell('a', 0, CRATES), cell('b', 10)],
  assets: [],
};
const [A, B] = WORLD.cells as [WorldAssetCell, WorldAssetCell];

const CRATE_SCENE: SceneAsset = {
  kind: 'scene',
  entities: {
    crate: { components: { Transform: { pos: [5, 1, 5] }, WorldObject: { id: 'crate' } } },
    lid: { components: { Transform: { pos: [0, 0.5, 0] }, ChildOf: { parent: 'crate' } } },
  },
};

function open() {
  const world = new World();
  for (const component of [
    SceneInstance,
    ChildOf,
    Children,
    Transform,
    GlobalTransform,
    WorldObject,
  ])
    world.components.register(component).unwrap();
  const registry = new AssetRegistry();
  for (const contribution of defaultAssetDecoderContributions)
    registry.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
  world.bindAssets(registry).unwrap();
  const authored = registry.create(CRATE_SCENE).unwrap();
  const loads: string[] = [];
  const load = async (guid: string) => {
    loads.push(guid);
    registry.retain(authored);
    return ok(authored);
  };
  // The object Scene is published under its GUID; this test serves it from memory.
  const assets = new Proxy(registry, {
    get(target, key) {
      if (key === 'load') return load;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const objects = new WorldObjects(world, assets, WORLD, () => 0);
  /** Updates until loads finish: one update starts a load, the next places what it loaded. */
  const settle = async () => {
    objects.update();
    await Promise.resolve();
    await Promise.resolve();
    objects.update();
  };
  return { world, objects, settle, loads };
}

/** Placed objects by id: the entity carrying the id and its position. */
function placed(world: World): Map<string, { entity: EntityHandle; pos: number[] }> {
  const found = new Map<string, { entity: EntityHandle; pos: number[] }>();
  const query = world.query({ read: [WorldObject, Transform] }).unwrap();
  for (const span of query.spans().unwrap())
    for (let row = 0; row < span.length; row++) {
      const entity = span.entities[row] as EntityHandle;
      const id = world.get(entity, WorldObject).unwrap().id;
      found.set(id, { entity, pos: [...world.get(entity, Transform).unwrap().pos] });
    }
  return found;
}

describe('WorldObjects', () => {
  it("places a cell's objects once it is active and keeps their state while it is away", async () => {
    const { world, objects, settle } = open();
    objects.show(A);
    expect(objects.ready([1, 1, 9, 9])).toBe(false);
    await settle();
    expect(objects.ready([1, 1, 9, 9])).toBe(true);
    const crate = placed(world).get('crate');
    expect(crate?.pos).toEqual([5, 1, 5]);
    world.set(crate?.entity as EntityHandle, Transform, { pos: [6, 1, 4] }).unwrap();

    objects.hide(A);
    expect(placed(world).size).toBe(0);
    expect(objects.inspect()).toMatchObject({ live: 0, waiting: 1, destroyed: 0 });

    objects.show(A);
    await settle();
    expect(placed(world).get('crate')?.pos).toEqual([6, 1, 4]);
    expect(objects.inspect()).toMatchObject({ live: 1, waiting: 0 });
  });

  it('collects an object that moves onto ground that is not active, and places it there later', async () => {
    const { world, objects, settle } = open();
    objects.show(A);
    await settle();
    const crate = placed(world).get('crate')?.entity as EntityHandle;
    world.set(crate, Transform, { pos: [15, 1, 5] }).unwrap();
    objects.update();
    expect(placed(world).size).toBe(0);
    expect(objects.ready([11, 1, 19, 9])).toBe(false);

    // Leaving its first cell does not lose it: it waits for the cell it moved onto.
    objects.hide(A);
    objects.show(B);
    await settle();
    expect(placed(world).get('crate')?.pos).toEqual([15, 1, 5]);
    expect(objects.ready([11, 1, 19, 9])).toBe(true);

    // The cell it came from returns without a second copy.
    objects.show(A);
    await settle();
    expect(placed(world).size).toBe(1);
  });

  it('keeps an object the game despawned destroyed when its cell returns', async () => {
    const { world, objects, settle } = open();
    objects.show(A);
    await settle();
    const crate = placed(world).get('crate')?.entity as EntityHandle;
    world.despawn(crate).unwrap();
    objects.update();
    expect(objects.inspect()).toMatchObject({ live: 0, destroyed: 1 });
    objects.hide(A);
    objects.show(A);
    await settle();
    expect(placed(world).size).toBe(0);
  });

  it('saves and restores records, destroyed objects and adopted objects', async () => {
    const first = open();
    first.objects.show(A);
    await first.settle();
    const crate = placed(first.world).get('crate')?.entity as EntityHandle;
    first.world.set(crate, Transform, { pos: [2, 1, 8] }).unwrap();
    const spawned = first.world.spawn({ component: Transform, data: { pos: [3, 0, 3] } }).unwrap();
    expect(first.objects.adopt(spawned)).toEqual(ok('spawn/1'));
    const snapshot = JSON.parse(JSON.stringify(first.objects.snapshot()));
    expect(snapshot).toMatchObject({ version: 1, spawned: 1 });
    expect(snapshot.objects.map((o: { id: string; home?: string }) => [o.id, o.home])).toEqual([
      ['crate', 'a'],
      ['spawn/1', 'a'],
    ]);

    const second = open();
    expect(second.objects.restore(snapshot).ok).toBe(true);
    second.objects.show(A);
    await second.settle();
    const restored = placed(second.world);
    expect(restored.get('crate')?.pos).toEqual([2, 1, 8]);
    expect(restored.get('spawn/1')?.pos).toEqual([3, 0, 3]);
    // The next adopted object continues the numbering.
    const another = second.world.spawn({ component: Transform, data: { pos: [1, 0, 1] } }).unwrap();
    expect(second.objects.adopt(another)).toEqual(ok('spawn/2'));
  });

  it('refuses a snapshot that names a cell the world does not have', () => {
    const { objects } = open();
    const restored = objects.restore({
      version: 1,
      spawned: 0,
      objects: [{ id: 'crate', home: 'elsewhere', at: [0, 0, 0], state: CRATE_SCENE }],
    });
    expect(restored.ok).toBe(false);
    if (!restored.ok) expect(restored.error.code).toBe('world-streaming-invalid-object');
    expect(objects.inspect().failure).toContain('restore: crate home');
  });

  it('settles a region once it is ready, and answers false when the world closes first', async () => {
    const { objects, settle } = open();
    const settled = objects.settle([1, 1, 9, 9]);
    const never = objects.settle([11, 1, 19, 9]);
    objects.show(A);
    await settle();
    await expect(settled).resolves.toBe(true);
    objects.close();
    await expect(never).resolves.toBe(false);
  });

  it('loads an object Scene only while something needs it', async () => {
    const { objects, settle, loads } = open();
    objects.show(B);
    await settle();
    expect(loads).toEqual([]);
    objects.show(A);
    await settle();
    expect(loads).toEqual([CRATES]);
  });
});
