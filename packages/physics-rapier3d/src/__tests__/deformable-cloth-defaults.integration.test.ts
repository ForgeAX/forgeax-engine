// A cloth with no physics block must behave like fabric at any control-mesh resolution:
// it hangs at its authored length, comes to rest, and carries an ordinary rigid body.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Collider,
  ColliderShapeValue,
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
import type { ClothPhysics } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('deformable-cloth-defaults', () => {
  /** A `nu` x `nv` sheet spanning `u` and `v` from the origin, pinned where `pin` says. */
  function sheet(
    nu: number,
    nv: number,
    u: readonly [number, number, number],
    v: readonly [number, number, number],
    pin: (i: number, j: number) => boolean,
    physics?: ClothPhysics,
  ) {
    const rest: number[] = [];
    const triangles: number[] = [];
    const pinned: number[] = [];
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        const s = i / (nu - 1);
        const t = j / (nv - 1);
        rest.push(u[0] * s + v[0] * t, u[1] * s + v[1] * t, u[2] * s + v[2] * t);
        if (pin(i, j)) pinned.push(j * nu + i);
        if (i < nu - 1 && j < nv - 1) {
          const a = j * nu + i;
          triangles.push(a, a + 1, a + nu + 1, a, a + nu + 1, a + nu);
        }
      }
    const count = rest.length / 3;
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(rest),
        normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 1 : 0)),
        tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
          k % 4 === 0 || k % 4 === 3 ? 1 : 0,
        ),
        uv: Float32Array.from({ length: count * 2 }, () => 0),
      },
      indices: Uint32Array.from(triangles),
    })
      .build()
      .unwrap();
    return bakeClothSurface('sheet-display', mesh, rest, triangles, {
      pinnedNodes: pinned,
      ...(physics ? { physics } : {}),
    }).unwrap();
  }

  async function setup() {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const component of [Transform, GlobalTransform, Cloth, Flesh])
      world.components.register(component).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    const spawn = (asset: ReturnType<typeof sheet>, y: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: [0, y, 0] } },
          { component: Cloth, data: { asset: assets.create(asset).unwrap() as never } },
          { component: Deformable, data: { enabled: true } },
        )
        .unwrap();
    /** Steps `seconds` and returns the time after which the pose stopped being rewritten. */
    const settle = (entity: EntityHandle, seconds: number) => {
      let last = -1;
      let restedAt = 0;
      for (let i = 1; i <= seconds * 60; i++) {
        world.update(1 / 60);
        const sequence = world.get(entity, Cloth).unwrap().sequence;
        if (sequence !== last) restedAt = i / 60;
        last = sequence;
      }
      return restedAt;
    };
    const lowest = (entity: EntityHandle) => {
      const particles = pw.getDeformableParticles?.(Number(entity));
      if (!particles?.ok) throw new Error('deformable particles unavailable');
      let low = Number.POSITIVE_INFINITY;
      for (let i = 1; i < particles.value.positions.length; i += 3)
        low = Math.min(low, particles.value.positions[i] as number);
      return low;
    };
    return {
      world,
      pw,
      spawn,
      settle,
      lowest,
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  const LENGTH = 1.2;
  const flag = (nu: number, nv: number, physics?: ClothPhysics) =>
    sheet(nu, nv, [2, 0, 0], [0, -LENGTH, 0], (_, j) => j === 0, physics);

  describe('cloth defaults', () => {
    it('hangs at its authored length and rests, independent of resolution', async () => {
      const hangs: number[] = [];
      for (const [nu, nv] of [
        [17, 9],
        [33, 17],
        [65, 33],
      ] as const) {
        const t = await setup();
        try {
          const entity = t.spawn(flag(nu, nv), 3);
          const restedAt = t.settle(entity, 8);
          const hang = 3 - t.lowest(entity);
          hangs.push(hang);
          expect(hang, `${nu}x${nv} hang`).toBeGreaterThan(LENGTH * 0.99);
          expect(hang, `${nu}x${nv} hang`).toBeLessThan(LENGTH * 1.05);
          expect(restedAt, `${nu}x${nv} rest time`).toBeLessThanOrEqual(5);
        } finally {
          t.dispose();
        }
      }
      expect((Math.max(...hangs) - Math.min(...hangs)) / LENGTH).toBeLessThan(0.03);
    }, 120_000);

    it('keeps carrying a ball after the cloth has calmed under it', async () => {
      // A calm cloth is put to sleep. Doing that while the ball on it was still awake froze the
      // cloth alone, and the ball then fell through it; where it landed decided whether that showed.
      for (const x of [1.0, 1.01, 1.031, 1.05, 1.1]) {
        const n = 17;
        const t = await setup();
        try {
          t.spawn(
            sheet(
              n,
              n,
              [2, 0, 0],
              [0, 0, 2],
              (i, j) => i === 0 || j === 0 || i === n - 1 || j === n - 1,
            ),
            2,
          );
          t.world.update(1 / 60);
          const ball = t.world
            .spawn(
              { component: Transform, data: { pos: [x, 2.5, x] } },
              { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
              { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.1 } },
            )
            .unwrap();
          for (let i = 0; i < 600; i++) t.world.update(1 / 60);
          const y = t.world.get(ball, Transform).unwrap().pos[1] as number;
          expect(y, `ball dropped at ${x}`).toBeGreaterThan(1.4);
          expect(y, `ball dropped at ${x}`).toBeLessThan(2.3);
        } finally {
          t.dispose();
        }
      }
    }, 120_000);

    it('carries a 1 kg ball at each resolution', async () => {
      for (const n of [17, 33, 65]) {
        const t = await setup();
        try {
          t.spawn(
            sheet(
              n,
              n,
              [2, 0, 0],
              [0, 0, 2],
              (i, j) => i === 0 || j === 0 || i === n - 1 || j === n - 1,
            ),
            2,
          );
          t.world.update(1 / 60);
          const ball = t.world
            .spawn(
              { component: Transform, data: { pos: [1.03, 2.5, 1.03] } },
              { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
              { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.1 } },
            )
            .unwrap();
          for (let i = 0; i < 360; i++) t.world.update(1 / 60);
          const y = t.world.get(ball, Transform).unwrap().pos[1] as number;
          expect(y, `${n}x${n} ball height`).toBeGreaterThan(1.4);
          expect(y, `${n}x${n} ball height`).toBeLessThan(2.3);
        } finally {
          t.dispose();
        }
      }
    }, 120_000);

    it('every preset hangs within 5% and rests', async () => {
      for (const preset of ['silk', 'cotton', 'denim', 'leather', 'rubber'] as const) {
        const t = await setup();
        try {
          const entity = t.spawn(flag(17, 9, { preset }), 3);
          const restedAt = t.settle(entity, 8);
          const hang = 3 - t.lowest(entity);
          expect(hang, `${preset} hang`).toBeGreaterThan(LENGTH * 0.95);
          expect(hang, `${preset} hang`).toBeLessThan(LENGTH * 1.05);
          expect(restedAt, `${preset} rest time`).toBeLessThan(5);
        } finally {
          t.dispose();
        }
      }
    }, 120_000);

    it('derives node mass from areal density, so total mass does not depend on resolution', async () => {
      for (const [nu, nv] of [
        [9, 5],
        [33, 17],
      ] as const) {
        const t = await setup();
        try {
          const asset = sheet(nu, nv, [2, 0, 0], [0, -LENGTH, 0], () => false, {
            arealDensity: 0.5,
          });
          const entity = t.world
            .spawn(
              { component: Transform, data: { pos: [0, 3, 0] } },
              {
                component: Cloth,
                data: { asset: (t.world.assets as AssetRegistry).create(asset).unwrap() as never },
              },
              { component: Deformable, data: { enabled: true, gravityScale: 0 } },
            )
            .unwrap();
          t.world.update(1 / 60);
          const count = nu * nv;
          const impulse = 1e-3;
          const impulses = new Float32Array(count * 3);
          for (let k = 0; k < count; k++) impulses[k * 3] = impulse;
          expect(t.pw.applyDeformableParticleImpulses?.(Number(entity), { impulses }).ok).toBe(
            true,
          );
          const particles = t.pw.getDeformableParticles?.(Number(entity));
          if (!particles?.ok) throw new Error('deformable particles unavailable');
          let speed = 0;
          for (let k = 0; k < count; k++) speed += particles.value.velocities[k * 3] as number;
          const totalMass = (impulse / (speed / count)) * count;
          expect(totalMass, `${nu}x${nv} total mass`).toBeGreaterThan(0.5 * 2 * LENGTH * 0.97);
          expect(totalMass, `${nu}x${nv} total mass`).toBeLessThan(0.5 * 2 * LENGTH * 1.03);
        } finally {
          t.dispose();
        }
      }
    });
  });
});
