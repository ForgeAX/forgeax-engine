import { defineSystem, type EntityHandle, FixedUpdate, Update } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  CollidingEntities,
  type CollisionEventRecord,
  PhysicsWorld2DResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { createTestWorld2D, type TestWorld2D } from './support/world-2d.js';

const box = (t: TestWorld2D, x: number, y: number, extra: Record<string, unknown> = {}) =>
  t.world
    .spawn(
      { component: Transform, data: { pos: [x, y, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.5, 0.5, 0], ...extra },
      },
      { component: CollidingEntities, data: {} },
    )
    .unwrap();
const moveTo = (t: TestWorld2D, entity: EntityHandle, x: number, y: number) =>
  t.world.set(entity, Transform, { pos: [x, y, 0] }).unwrap();
const brief = (events: readonly CollisionEventRecord[]) =>
  events.map((event) => `${event.type}:${event.entityA}:${event.entityB}`);

it('reports a sensor overlap starting and stopping once to every reader', async () => {
  const t = await createTestWorld2D();
  try {
    const player = box(t, 0, 0);
    const trigger = box(t, 5, 0, { isSensor: true });
    const fixedReader: string[] = [];
    const updateReader: string[] = [];
    const reader = (into: string[]) => {
      let seen = 0;
      return defineSystem({
        name: `reader-${into === fixedReader ? 'fixed' : 'update'}`,
        queries: [],
        fn(world) {
          for (const event of world.getResource(PhysicsWorld2DResource).collisionEvents(seen)) {
            seen = event.sequence;
            into.push(`${event.type}:${event.entityA}:${event.entityB}`);
          }
        },
      });
    };
    t.world.addSystem(FixedUpdate, reader(fixedReader)).unwrap();
    t.world.addSystem(Update, reader(updateReader)).unwrap();

    // Spawning apart reports nothing, however many steps pass.
    t.step(5);
    expect(t.physics.collisionEvents()).toEqual([]);

    moveTo(t, player, 5, 0);
    t.step(3);
    moveTo(t, player, 0, 0);
    t.step(3);

    const [low, high] = player < trigger ? [player, trigger] : [trigger, player];
    const expected = [`started:${low}:${high}`, `stopped:${low}:${high}`];
    // Whether the fixed reader runs before or after the physics systems, it still
    // sees each record exactly once.
    t.step(2);
    expect(updateReader).toEqual(expected);
    expect(fixedReader).toEqual(expected);
  } finally {
    t.dispose();
  }
});

it('reports stopped once when a touching entity is despawned', async () => {
  const t = await createTestWorld2D();
  try {
    const player = box(t, 0, 0);
    const pickup = box(t, 0.5, 0, { isSensor: true });
    t.step(2);
    const cursor = t.physics.collisionEvents().at(-1)?.sequence ?? 0;
    expect(brief(t.physics.collisionEvents())).toHaveLength(1);

    t.world.despawn(pickup).unwrap();
    t.step(3);

    const after = t.physics.collisionEvents(cursor);
    expect(after.filter((event) => event.type === 'stopped')).toHaveLength(1);
    expect(after.filter((event) => event.type === 'started')).toHaveLength(0);
    expect(Array.from(t.world.get(player, CollidingEntities).unwrap().entities)).toEqual([]);
  } finally {
    t.dispose();
  }
});

it('lets a per-update reader see every fixed step of a catch-up update', async () => {
  const t = await createTestWorld2D();
  try {
    const player = box(t, 0, 0);
    box(t, 5, 0, { isSensor: true });
    t.step(2);
    let seen = 0;
    const received: string[] = [];
    let fixedSteps = 0;
    t.world
      .addSystem(
        FixedUpdate,
        defineSystem({
          name: 'in-and-out',
          queries: [],
          fn() {
            // Enter on one fixed step and leave on the next, inside one update.
            fixedSteps += 1;
            moveTo(t, player, fixedSteps % 2 === 1 ? 5 : 0, 0);
          },
        }),
      )
      .unwrap();
    for (let update = 0; update < 6; update++) {
      t.world.update(2 / 60).unwrap();
      for (const event of t.physics.collisionEvents(seen)) {
        seen = event.sequence;
        received.push(event.type);
      }
    }
    expect(fixedSteps).toBe(12);
    const starts = received.filter((type) => type === 'started').length;
    const stops = received.filter((type) => type === 'stopped').length;
    expect(starts).toBeGreaterThanOrEqual(5);
    expect(Math.abs(starts - stops)).toBeLessThanOrEqual(1);
    received.forEach((type, index) => {
      expect(type).toBe(index % 2 === 0 ? 'started' : 'stopped');
    });
  } finally {
    t.dispose();
  }
});

it('retains a bounded number of records while contacts keep changing', async () => {
  const t = await createTestWorld2D();
  try {
    const player = box(t, 0, 0);
    box(t, 5, 0, { isSensor: true });
    let last = 0;
    for (let step = 0; step < 2_000; step++) {
      moveTo(t, player, step % 4 < 2 ? 5 : 0, 0);
      t.step();
      last = t.physics.collisionEvents().at(-1)?.sequence ?? last;
      expect(t.physics.collisionEvents().length).toBeLessThanOrEqual(8);
    }
    expect(last).toBeGreaterThan(900);
  } finally {
    t.dispose();
  }
});
