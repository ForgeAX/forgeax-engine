import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import {
  ChildOf,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';

// Both writeback paths (packed FXP1 rows and fine-grained objects) store parented poses.
it.each([
  'fxp1',
  'fine-grained',
] as const)('keeps dynamic bodies under a moved, turned parent where physics put them (%s)', async (batchMode) => {
  const module = await loadRapier3D();
  if ('code' in module) throw module;
  const world = new World();
  for (const component of [Transform, GlobalTransform, ChildOf])
    world.components.register(component).unwrap();
  registerPhysicsComponents(world);
  const releasePropagation = registerPropagateTransforms(world);
  const physics = createRapier3DPhysicsWorld(module, { batchMode });
  world.insertResource(PhysicsWorldResource, physics);
  const releasePhysics = registerPhysicsSystems(world);
  try {
    // The parent sits at (10, 5, 0) turned a quarter turn about Z, as a placed prefab root does.
    const half = Math.SQRT1_2;
    const parent = world
      .spawn({ component: Transform, data: { pos: [10, 5, 0], quat: [0, 0, half, half] } })
      .unwrap();
    const ball = (extra: readonly unknown[] = []) =>
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.25 } },
          ...(extra as never[]),
        )
        .unwrap();
    const child = ball([{ component: ChildOf, data: { parent } }]);
    const free = ball();
    world.set(free, Transform, { pos: [-10, 5, 0] }).unwrap();
    const worldPosition = (entity: EntityHandle) => {
      const matrix = world.get(entity, GlobalTransform).unwrap().world;
      return [matrix[12] as number, matrix[13] as number, matrix[14] as number];
    };
    for (let step = 0; step < 30; step++) world.update(1 / 60).unwrap();
    const [x, y, z] = worldPosition(child);
    const [freeX, freeY] = worldPosition(free);
    // Both fall the same distance straight down in the world.
    expect(x).toBeCloseTo(10, 3);
    expect(z).toBeCloseTo(0, 3);
    expect(freeX).toBeCloseTo(-10, 3);
    expect(y).toBeLessThan(4.5);
    expect(y).toBeCloseTo(freeY as number, 3);
    // The parent is turned, so the world's downward fall is along the child's local -X.
    // The body has not turned in the world, so its local rotation is still the authored one.
    const local = world.get(child, Transform).unwrap();
    expect(local.pos[0]).toBeCloseTo((y as number) - 5, 3);
    expect(local.pos[1]).toBeCloseTo(0, 3);
    expect(local.quat[2]).toBeCloseTo(0, 3);
    expect(local.quat[3]).toBeCloseTo(1, 3);
  } finally {
    releasePhysics();
    releasePropagation();
    physics.dispose();
  }
});
