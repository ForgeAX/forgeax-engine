import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import {
  ChildOf,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { createTestWorld2D } from './support/world-2d.js';

// Both writeback paths (packed FXP1 rows and fine-grained objects) store parented poses.
it.each([
  'fxp1',
  'fine-grained',
] as const)('keeps a dynamic body under a moved, turned parent where physics put it (%s)', async (batchMode) => {
  const t = await createTestWorld2D({ batchMode });
  t.world.components.register(ChildOf).unwrap();
  const releasePropagation = registerPropagateTransforms(t.world);
  try {
    // The parent sits at (10, 5) turned a quarter turn about Z, as a placed prefab root does.
    const half = Math.SQRT1_2;
    const parent = t.world
      .spawn({ component: Transform, data: { pos: [10, 5, 0], quat: [0, 0, half, half] } })
      .unwrap();
    const body = t.world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: ChildOf, data: { parent } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.25 } },
      )
      .unwrap();
    const worldPosition = (entity: EntityHandle) => {
      const matrix = t.world.get(entity, GlobalTransform).unwrap().world;
      return [matrix[12] as number, matrix[13] as number] as const;
    };
    t.step(30);
    const [x, y] = worldPosition(body);
    // It falls straight down in the world from where the parent placed it.
    expect(x).toBeCloseTo(10, 3);
    expect(y).toBeLessThan(4.5);
    expect(y).toBeGreaterThan(0);
    // The parent is turned, so the world's downward fall is along the body's local -X.
    const local = t.world.get(body, Transform).unwrap().pos;
    expect(local[0]).toBeCloseTo(y - 5, 3);
    expect(local[1]).toBeCloseTo(0, 3);
  } finally {
    releasePropagation();
    t.dispose();
  }
});
