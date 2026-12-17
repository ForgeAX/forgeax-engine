import {
  Collider,
  ColliderShapeValue,
  CollidingEntities,
  type CollisionEventRecord,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import physics3d from '@forgeax/engine/physics-rapier3d';
import { Transform } from '@forgeax/engine/scene';
import { CheckList, defineFeature } from '../../lab/feature';
import { spawnCamera } from '../../lab/stage';
import { waitForPhysicsWorld, waitUntil } from './support/live';

export default defineFeature({
  title: 'Collision events',
  catalog: 'Collision pairs/events',
  kind: 'probe',
  appOptions: { plugins: [physics3d] },
  summary:
    'The PhysicsCollisionSync phase writes CollidingEntities on entities that carry it, and PhysicsWorld.collisionEvents(after) reports each started/stopped pair change once to a reader that keeps its last sequence. Sensors report overlap without blocking.',
  expect:
    'All checks pass: a falling ball lists the floor in CollidingEntities, a sensor volume lists the ball passing through it, a per-frame reader receives one started record per pair and a stopped record after teleporting away, with increasing sequences, and a caught-up reader receives nothing.',
  async setup({ world, frames }) {
    const checks = new CheckList();
    spawnCamera(world);
    const { physics } = await waitForPhysicsWorld(world, frames, PhysicsWorldResource);
    checks.ok('PhysicsWorld resource inserted', physics !== undefined);
    if (physics?.collisionEvents === undefined) return { checks: () => checks.items };
    // One reader: it keeps the last sequence it handled and reads once per frame.
    const received: CollisionEventRecord[] = [];
    let cursor = 0;
    const readEvents = () => {
      for (const event of physics.collisionEvents?.(cursor) ?? []) {
        received.push(event);
        cursor = event.sequence;
      }
    };
    const collidingWith = (entity: number): readonly number[] => {
      const read = world.get(entity as never, CollidingEntities);
      return read.ok
        ? Array.from((read.value as unknown as { entities: ArrayLike<number> }).entities)
        : [];
    };
    const floor = world
      .spawn(
        { component: Transform, data: { pos: [0, -0.5, 0] } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [10, 0.5, 10] },
        },
      )
      .unwrap();
    const sensor = world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 0] } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [1, 0.3, 1], isSensor: true },
        },
        { component: CollidingEntities, data: {} },
      )
      .unwrap();
    const ball = world
      .spawn(
        { component: Transform, data: { pos: [0, 4, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.4 } },
        { component: CollidingEntities, data: {} },
      )
      .unwrap();
    const sensed = await waitUntil(
      frames,
      () => {
        readEvents();
        return collidingWith(sensor).includes(ball);
      },
      300,
    );
    checks.ok(
      'sensor CollidingEntities lists the passing ball',
      sensed !== undefined,
      `sensor=${collidingWith(sensor)}`,
    );
    const touched = await waitUntil(
      frames,
      () => {
        readEvents();
        return collidingWith(ball).includes(floor);
      },
      600,
    );
    checks.ok(
      'ball CollidingEntities lists the floor',
      touched !== undefined,
      `ball=${collidingWith(ball)}`,
    );
    checks.ok('ball never blocked by the sensor (it reached the floor)', touched !== undefined);
    const count = (type: CollisionEventRecord['type'], a: number, b: number) =>
      received.filter(
        (event) =>
          event.type === type &&
          ((event.entityA === a && event.entityB === b) ||
            (event.entityA === b && event.entityB === a)),
      ).length;
    checks.equal('one started(ball, sensor) record', count('started', ball, sensor), 1);
    checks.ok(
      'started(ball, floor) received',
      count('started', ball, floor) >= 1,
      `events=${received.length}`,
    );
    checks.ok(
      'sequences increase',
      received.every(
        (event, index) =>
          index === 0 || event.sequence > (received[index - 1] as CollisionEventRecord).sequence,
      ),
    );
    checks.equal('a caught-up reader receives nothing', physics.collisionEvents(cursor).length, 0);
    physics.teleport(ball, Float32Array.of(20, 5, 0) as never);
    const cleared = await waitUntil(
      frames,
      () => {
        readEvents();
        return collidingWith(ball).length === 0;
      },
      120,
    );
    checks.ok(
      'leaving contact clears CollidingEntities',
      cleared !== undefined,
      `ball=${collidingWith(ball)}`,
    );
    readEvents();
    checks.ok(
      'stopped record for the ball after leaving',
      received.some(
        (event) => event.type === 'stopped' && (event.entityA === ball || event.entityB === ball),
      ),
    );
    return { checks: () => checks.items };
  },
});
