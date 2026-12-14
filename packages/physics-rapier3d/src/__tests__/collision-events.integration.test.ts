import { defineSystem, type EntityHandle, FixedUpdate, Update, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  CollidingEntities,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';

async function fixture() {
  const module = await loadRapier3D();
  if ('code' in module) throw module;
  const world = new World();
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  registerPhysicsComponents(world);
  const physics = createRapier3DPhysicsWorld(module);
  world.insertResource(PhysicsWorldResource, physics);
  const release = registerPhysicsSystems(world);
  const sphere = (x: number, y: number, z: number, isSensor = false) =>
    world
      .spawn(
        { component: Transform, data: { pos: [x, y, z] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5, isSensor } },
        { component: CollidingEntities, data: {} },
      )
      .unwrap();
  return {
    world,
    physics,
    sphere,
    moveTo: (entity: EntityHandle, x: number, y: number, z: number) =>
      world.set(entity, Transform, { pos: [x, y, z] }).unwrap(),
    step(count = 1) {
      for (let index = 0; index < count; index++) world.update(1 / 60).unwrap();
    },
    dispose() {
      release();
      physics.dispose();
    },
  };
}

it('reports nothing for bodies spawned apart, wherever they are placed', async () => {
  const t = await fixture();
  try {
    // A player at the origin and pickups spawned at their own positions on the same frame.
    const player = t.sphere(0, 0.5, 0);
    for (let index = 0; index < 12; index++) t.sphere(4 + index, 1, -3, true);
    t.step(10);
    expect(t.physics.collisionEvents()).toEqual([]);
    expect(Array.from(t.world.get(player, CollidingEntities).unwrap().entities)).toEqual([]);
  } finally {
    t.dispose();
  }
});

it('reports a sensor overlap starting and stopping once to every reader', async () => {
  const t = await fixture();
  try {
    const player = t.sphere(0, 0, 0);
    const trigger = t.sphere(5, 0, 0, true);
    const readers: Record<string, string[]> = { fixed: [], update: [] };
    for (const [name, schedule] of [
      ['fixed', FixedUpdate],
      ['update', Update],
    ] as const) {
      let seen = 0;
      t.world
        .addSystem(
          schedule,
          defineSystem({
            name: `reader-${name}`,
            queries: [],
            fn(world) {
              const events = world.getResource(PhysicsWorldResource).collisionEvents?.(seen) ?? [];
              for (const event of events) {
                seen = event.sequence;
                readers[name]?.push(`${event.type}:${event.entityA}:${event.entityB}`);
              }
            },
          }),
        )
        .unwrap();
    }
    t.step(3);
    t.moveTo(player, 5, 0, 0);
    t.step(3);
    t.moveTo(player, 0, 0, 0);
    t.step(5);

    const [low, high] = player < trigger ? [player, trigger] : [trigger, player];
    const expected = [`started:${low}:${high}`, `stopped:${low}:${high}`];
    expect(readers.update).toEqual(expected);
    expect(readers.fixed).toEqual(expected);
  } finally {
    t.dispose();
  }
});

it('reports stopped once when a touching entity is despawned', async () => {
  const t = await fixture();
  try {
    const player = t.sphere(0, 0, 0);
    const pickup = t.sphere(0.5, 0, 0, true);
    t.step(2);
    const first = t.physics.collisionEvents();
    expect(first.map((event) => event.type)).toEqual(['started']);
    const cursor = first.at(-1)?.sequence ?? 0;

    t.world.despawn(pickup).unwrap();
    t.step(3);

    expect(t.physics.collisionEvents(cursor).map((event) => event.type)).toEqual(['stopped']);
    expect(Array.from(t.world.get(player, CollidingEntities).unwrap().entities)).toEqual([]);
  } finally {
    t.dispose();
  }
});

it('retains a bounded number of records while contacts keep changing', async () => {
  const t = await fixture();
  try {
    const player = t.sphere(0, 0, 0);
    t.sphere(5, 0, 0, true);
    let last = 0;
    for (let step = 0; step < 2_000; step++) {
      t.moveTo(player, step % 4 < 2 ? 5 : 0, 0, 0);
      t.step();
      const retained = t.physics.collisionEvents();
      last = retained.at(-1)?.sequence ?? last;
      expect(retained.length).toBeLessThanOrEqual(8);
    }
    expect(last).toBeGreaterThan(900);
  } finally {
    t.dispose();
  }
});
