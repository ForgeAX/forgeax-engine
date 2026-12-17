// A deformable is a first-class physics entity: raycasts, sweeps and collision events that
// touch it report its ECS entity, exactly as they do for a rigid body.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeFlesh, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Collider,
  ColliderShapeValue,
  CollidingEntities,
  Deformable,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import {
  Cloth,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('deformable-identity', () => {
  function jellyAsset() {
    const rest: number[] = [];
    const tetrahedra: number[] = [];
    for (let z = 0; z < 3; z++)
      for (let y = 0; y < 3; y++)
        for (let x = 0; x < 3; x++) rest.push((x - 1) * 0.5, y * 0.5, (z - 1) * 0.5);
    for (let z = 0; z < 2; z++)
      for (let y = 0; y < 2; y++)
        for (let x = 0; x < 2; x++) {
          const a = x + 3 * y + 9 * z;
          for (const [i, j, positive] of [
            [1, 3, 1],
            [3, 9, 1],
            [9, 1, 1],
            [3, 1, 0],
            [9, 3, 0],
            [1, 9, 0],
          ] as const) {
            const b = a + i;
            const c = b + j;
            tetrahedra.push(a, positive ? b : c, positive ? c : b, a + 13);
          }
        }
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0, 0.5, 0, 0.2, 0.5, 0, 0, 0.7, 0),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    return bakeFlesh('jelly-display', mesh, rest, tetrahedra, {
      physics: {
        solver: 'constraints',
        cellModel: 'neohookean',
        stretch: { naturalFrequency: 6, dampingRatio: 0.45 },
        youngModulus: 180,
        poissonRatio: 0.4,
        volumePreservation: true,
        particleMass: 0.1,
        particleRadius: 0.04,
      },
    }).unwrap();
  }

  describe('deformable identity', () => {
    it('reports the deformable entity from a raycast, a sweep and collision events', async () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const component of [Transform, GlobalTransform, Cloth, Flesh])
        world.components.register(component).unwrap();
      registerPropagateTransforms(world);
      const pw = createRapier3DPhysicsWorld(await loadRapier3D());
      world.insertResource(PhysicsWorldResource, pw);
      const teardown = registerPhysicsSystems(world);
      const step = (count: number) => {
        for (let i = 0; i < count; i++) world.update(1 / 60);
      };
      try {
        world
          .spawn(
            { component: Transform, data: { pos: [0, -0.1, 0] } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.cuboid, halfExtents: [10, 0.1, 10] },
            },
          )
          .unwrap();
        const jelly = world
          .spawn(
            { component: Transform, data: { pos: [0, 0.05, 0] } },
            { component: Flesh, data: { asset: assets.create(jellyAsset()).unwrap() } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();
        step(60);

        const down = pw.raycast([0.01, 5, 0.01] as never, [0, -1, 0] as never, 10);
        expect(down?.entity).toBe(Number(jelly));
        const side = pw.raycast([-5, 0.5, 0.01] as never, [1, 0, 0] as never, 10);
        expect(side?.entity).toBe(Number(jelly));

        const sweep = pw.sweepSphereAll?.([-5, 0.5, 0.01] as never, [5, 0.5, 0.01] as never, 0.1);
        expect(sweep?.ok).toBe(true);
        expect(sweep?.ok && sweep.value.some((hit) => hit.entity === Number(jelly))).toBe(true);

        const ball = world
          .spawn(
            { component: Transform, data: { pos: [0, 2.5, 0] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
            { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.2 } },
            { component: CollidingEntities, data: {} },
          )
          .unwrap();
        const events: { type: string; entityA: number; entityB: number }[] = [];
        let listed = false;
        for (let i = 0; i < 120; i++) {
          step(1);
          events.push(...pw.drainCollisionEvents());
          const touching = world.get(ball, CollidingEntities);
          listed ||= touching.ok && Array.from(touching.value.entities).includes(jelly);
        }
        const pair = (e: { entityA: number; entityB: number }) =>
          (e.entityA === Number(jelly) && e.entityB === Number(ball)) ||
          (e.entityB === Number(jelly) && e.entityA === Number(ball));
        expect(events.some((e) => e.type === 'started' && pair(e))).toBe(true);
        expect(listed).toBe(true);
      } finally {
        teardown();
        pw.dispose();
      }
    });
  });
});
