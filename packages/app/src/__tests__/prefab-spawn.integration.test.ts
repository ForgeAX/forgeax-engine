import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import { SceneInstance } from '@forgeax/engine-render';
import { ChildOf, GlobalTransform, Transform, worldDespawnScene } from '@forgeax/engine-scene';
import type { AssetHandle, SceneAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { createGameTest } from '../game-test';

/** A projectile authored as a Scene: a dynamic body with a child marker. */
const projectile = (radius: number): SceneAsset => ({
  kind: 'scene',
  entities: {
    body: {
      components: {
        Transform: { pos: [0, 0, 0] },
        RigidBody: { type: RigidBodyTypeValue.dynamic },
        Collider: { shape: ColliderShapeValue.sphere, radius },
      },
    },
    trail: { components: { Transform: { pos: [0, 0, -0.5] }, ChildOf: { parent: 'body' } } },
  },
});

async function fixture() {
  const game = await createGameTest({ plugins: [physics3d] });
  const assets = new AssetRegistry();
  game.world.bindAssets(assets).unwrap();
  const prefab = assets.create(projectile(0.25)).unwrap() as AssetHandle<'scene'>;
  const world = game.world;
  const spawnAt = (x: number, y: number, z: number): EntityHandle => {
    const root = assets.instantiate(prefab, world).unwrap();
    world.set(root, Transform, { pos: [x, y, z] }).unwrap();
    return root;
  };
  const members = (root: EntityHandle) =>
    Array.from(world.get(root, SceneInstance).unwrap().mapping) as EntityHandle[];
  return { game, assets, prefab, world, spawnAt, members };
}

it('spawns an authored prefab in a World that has no renderer', async () => {
  const t = await fixture();
  try {
    const root = t.spawnAt(10, 5, 0);
    const [body, trail] = t.members(root);
    expect(t.world.get(body as EntityHandle, ChildOf).unwrap().parent).toBe(root);
    expect(t.world.get(trail as EntityHandle, ChildOf).unwrap().parent).toBe(body);
    expect(t.world.hasComponent(body as EntityHandle, RigidBody)).toBe(true);
  } finally {
    await t.game.dispose();
  }
});

it('starts a placed prefab body at its placement, not at the authored origin', async () => {
  const t = await fixture();
  try {
    // A trigger sits on the authored origin; a prefab placed elsewhere must not touch it.
    t.world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.sphere, radius: 1, isSensor: true },
        },
      )
      .unwrap();
    const root = t.spawnAt(10, 5, 0);
    const [body] = t.members(root);
    t.game.step();
    const placed = t.world.get(body as EntityHandle, GlobalTransform).unwrap().world;
    expect(placed[12]).toBeCloseTo(10, 3);
    expect(placed[13]).toBeGreaterThan(4.9);
    t.game.step(5);
    expect(t.world.getResource(PhysicsWorldResource).collisionEvents?.()).toEqual([]);
  } finally {
    await t.game.dispose();
  }
});

it('reads the committed Scene in place and follows a replacement of its content', async () => {
  const t = await fixture();
  try {
    const read = vi.spyOn(t.assets, 'read');
    const first = t.spawnAt(0, 5, 0);
    expect(read).not.toHaveBeenCalled();
    t.assets.replace(t.prefab, projectile(0.75)).unwrap();
    const second = t.spawnAt(4, 5, 0);
    expect(read).not.toHaveBeenCalled();
    const radius = (root: EntityHandle) =>
      t.world.get(t.members(root)[0] as EntityHandle, Collider).unwrap().radius;
    expect(radius(first)).toBeCloseTo(0.25);
    expect(radius(second)).toBeCloseTo(0.75);
  } finally {
    await t.game.dispose();
  }
});

it('returns to its starting entity count under continuous spawning and retirement', async () => {
  const t = await fixture();
  try {
    const count = () => t.world.inspect().entityCount;
    const baseline = count();
    const live: EntityHandle[] = [];
    let peak = 0;
    for (let frame = 0; frame < 200; frame++) {
      for (let shot = 0; shot < 5; shot++) live.push(t.spawnAt(shot * 2, 20, frame % 7));
      // Retire out of spawn order: the oldest, then two from the middle of the list.
      while (live.length > 40) {
        const index = live.length % 3 === 0 ? 0 : live.length >> 1;
        worldDespawnScene(t.world, live.splice(index, 1)[0] as EntityHandle).unwrap();
      }
      t.game.step();
      peak = Math.max(peak, count());
    }
    // Forty live prefabs of three entities each: the root, the body and the trail.
    expect(peak).toBe(baseline + 40 * 3);
    const retired = live[0] as EntityHandle;
    for (const root of live) worldDespawnScene(t.world, root).unwrap();
    t.game.step();
    expect(count()).toBe(baseline);
    // Retiring an already retired root again leaves a fresh spawn untouched.
    const fresh = t.spawnAt(0, 5, 0);
    worldDespawnScene(t.world, retired);
    expect(t.members(fresh)).toHaveLength(2);
    expect(count()).toBe(baseline + 3);
  } finally {
    await t.game.dispose();
  }
});
