import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

// A cape worn by a moving character: the cloth is a child entity pinned along its collar, the
// character is a kinematic capsule. The cape must follow a walk, a dash and a stop without
// passing through the body.

import {
  Collider,
  ColliderShapeValue,
  Deformable,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  Wind,
} from '@forgeax/engine-physics';
import {
  ChildOf,
  Children,
  Cloth,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';

describeDualBackend('deformable-character', () => {
  /** With FORGEAX_MEASURE_DIR set, measured figures are also written there as evidence. */
  function report(name: string, data: unknown): void {
    const dir = process.env.FORGEAX_MEASURE_DIR;
    if (dir) writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  }

  const RADIUS = 0.3;
  const HALF_HEIGHT = 0.5;
  const NU = 9;
  const NV = 13;
  const WIDTH = 0.5;
  const LENGTH = 0.9;

  /** A cape in its own space: collar along Z at the origin, hanging down -Y. */
  function cape() {
    const rest: number[] = [];
    const triangles: number[] = [];
    const pinned: number[] = [];
    for (let j = 0; j < NV; j++)
      for (let i = 0; i < NU; i++) {
        rest.push(0, (-LENGTH * j) / (NV - 1), WIDTH * (i / (NU - 1) - 0.5));
        if (j === 0) pinned.push(i);
        if (i < NU - 1 && j < NV - 1) {
          const a = j * NU + i;
          triangles.push(a, a + 1, a + NU + 1, a, a + NU + 1, a + NU);
        }
      }
    const count = rest.length / 3;
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(rest),
        normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 0 ? 1 : 0)),
        tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
          k % 4 === 2 || k % 4 === 3 ? 1 : 0,
        ),
        uv: Float32Array.from({ length: count * 2 }, () => 0),
      },
      indices: Uint32Array.from(triangles),
    })
      .build()
      .unwrap();
    return bakeClothSurface('cape-display', mesh, rest, triangles, {
      pinnedNodes: pinned,
    }).unwrap();
  }

  describe('a cape on a moving character', () => {
    it('follows a walk, a 10 m/s dash and a stop without entering the body', async () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const component of [Transform, GlobalTransform, ChildOf, Children, Cloth, Flesh])
        world.components.register(component).unwrap();
      registerPropagateTransforms(world);
      const pw = createRapier3DPhysicsWorld(await loadRapier3D());
      world.insertResource(PhysicsWorldResource, pw);
      const teardown = registerPhysicsSystems(world);
      try {
        const character = world
          .spawn(
            { component: Transform, data: { pos: [0, 1, 0] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.capsule, radius: RADIUS, halfHeight: HALF_HEIGHT },
            },
          )
          .unwrap();
        // Collar 4 cm behind the back, at shoulder height. The character moves along +X.
        const worn = world
          .spawn(
            { component: Transform, data: { pos: [-(RADIUS + 0.04), 0.45, 0] } },
            { component: ChildOf, data: { parent: character } },
            { component: Cloth, data: { asset: assets.create(cape()).unwrap() as never } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();

        let x = 0;
        const sample = { inside: 0, deepest: 0, farthest: 0, frames: 0 };
        const run = (seconds: number, speed: number) => {
          for (let i = 0; i < Math.round(seconds * 60); i++) {
            x += speed / 60;
            world.set(character, Transform, { pos: [x, 1, 0] }).unwrap();
            world.update(1 / 60);
            const particles = pw.getDeformableParticles?.(Number(worn as EntityHandle));
            if (!particles?.ok) throw new Error('cape is not simulated');
            const body = world.get(character, Transform).unwrap().pos;
            const p = particles.value.positions;
            sample.frames += 1;
            for (let n = 0; n < p.length; n += 3) {
              const dx = (p[n] as number) - (body[0] as number);
              const dz = (p[n + 2] as number) - (body[2] as number);
              const dy = (p[n + 1] as number) - (body[1] as number);
              const along = Math.max(-HALF_HEIGHT, Math.min(HALF_HEIGHT, dy));
              const distance = Math.hypot(dx, dy - along, dz);
              // More than 1 cm inside the capsule surface counts as inside the body.
              if (distance < RADIUS - 0.01) sample.inside += 1;
              sample.deepest = Math.max(sample.deepest, RADIUS - distance);
              sample.farthest = Math.max(sample.farthest, Math.hypot(dx, dy, dz));
            }
          }
        };
        run(1, 0);
        const phases: Record<string, typeof sample> = {};
        for (const [name, seconds, speed] of [
          ['walk', 3, 1.5],
          ['dash', 0.5, 10],
          ['stop', 2, 0],
          ['back', 1, -3],
          ['rest', 2, 0],
        ] as const) {
          Object.assign(sample, { inside: 0, deepest: 0, farthest: 0, frames: 0 });
          run(seconds, speed);
          phases[name] = { ...sample };
        }
        report('cape', phases);
        for (const [name, result] of Object.entries(phases)) {
          expect(result.inside, `${name}: cape nodes inside the body`).toBe(0);
          // The cape stays attached: no node farther than its own length plus the collar offset.
          expect(result.farthest, `${name}: cape stays on the character`).toBeLessThan(1.7);
        }
      } finally {
        teardown();
        pw.dispose();
      }
    });

    it('a fast kinematic paddle pushes a hanging cloth instead of passing through it', async () => {
      const leftBehind: Record<string, number> = {};
      for (const speed of [2, 5, 10]) {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        for (const component of [Transform, GlobalTransform, ChildOf, Children, Cloth, Flesh])
          world.components.register(component).unwrap();
        registerPropagateTransforms(world);
        const pw = createRapier3DPhysicsWorld(await loadRapier3D());
        world.insertResource(PhysicsWorldResource, pw);
        const teardown = registerPhysicsSystems(world);
        try {
          // The cape asset hangs in the YZ plane from its collar; the paddle sweeps along +X.
          const cloth = world
            .spawn(
              { component: Transform, data: { pos: [0, 2, 0] } },
              { component: Cloth, data: { asset: assets.create(cape()).unwrap() as never } },
              { component: Deformable, data: { enabled: true } },
            )
            .unwrap();
          const paddle = world
            .spawn(
              { component: Transform, data: { pos: [-2, 1.4, 0] } },
              { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
              {
                component: Collider,
                data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.05, 0.5, 0.6] },
              },
            )
            .unwrap();
          for (let i = 0; i < 120; i++) world.update(1 / 60);
          let x = -2;
          let worst = 0;
          while (x < 0.7) {
            x += speed / 60;
            world.set(paddle, Transform, { pos: [x, 1.4, 0] }).unwrap();
            world.update(1 / 60);
            if (x < 0.15) continue;
            const particles = pw.getDeformableParticles?.(Number(cloth));
            if (!particles?.ok) throw new Error('cloth is not simulated');
            const p = particles.value.positions;
            let behind = 0;
            // Nodes within the paddle's face that are behind its back surface.
            for (let n = 0; n < p.length; n += 3)
              if (
                Math.abs((p[n + 1] as number) - 1.4) < 0.45 &&
                Math.abs(p[n + 2] as number) < 0.55 &&
                (p[n] as number) < x - 0.06
              )
                behind++;
            worst = Math.max(worst, behind);
          }
          leftBehind[String(speed)] = worst;
        } finally {
          teardown();
          pw.dispose();
        }
      }
      report('paddle', leftBehind);
      expect(leftBehind['2']).toBe(0);
    });

    it('keeps a denim cape outside the body across circular walk, dash, stop and crosswind', async () => {
      const denimCape = () => {
        const rest: number[] = [];
        const triangles: number[] = [];
        const pinned: number[] = [];
        for (let j = 0; j < NV; j++)
          for (let i = 0; i < NU; i++) {
            rest.push(0, (-LENGTH * j) / (NV - 1), WIDTH * (i / (NU - 1) - 0.5));
            if (j === 0) pinned.push(i);
            if (i < NU - 1 && j < NV - 1) {
              const a = j * NU + i;
              triangles.push(a, a + 1, a + NU + 1, a, a + NU + 1, a + NU);
            }
          }
        const count = rest.length / 3;
        const mesh = createMeshBuilder({
          attributes: {
            position: Float32Array.from(rest),
            normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 0 ? 1 : 0)),
            tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
              k % 4 === 2 || k % 4 === 3 ? 1 : 0,
            ),
            uv: Float32Array.from({ length: count * 2 }, () => 0),
          },
          indices: Uint32Array.from(triangles),
        })
          .build()
          .unwrap();
        return bakeClothSurface('denim-cape-wind', mesh, rest, triangles, {
          pinnedNodes: pinned,
          physics: { preset: 'denim' },
        }).unwrap();
      };

      const rapier = await loadRapier3D();
      // Exact phase offsets (initTicks) that previously triggered slanted hem penetration
      // when detect_rigid_vertices rejected unexposed vertices on the whipping bottom hem.
      for (const initTicks of [140, 165, 405]) {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        for (const component of [Transform, GlobalTransform, ChildOf, Children, Cloth, Flesh])
          world.components.register(component).unwrap();
        registerPropagateTransforms(world);
        const pw = createRapier3DPhysicsWorld(rapier);
        world.insertResource(PhysicsWorldResource, pw);
        world.insertResource(Wind, { velocity: [5, 0, 1.5], turbulence: 0.3 });
        const teardown = registerPhysicsSystems(world);
        try {
          const walkRadius = 1.15;
          const centreX = 0;
          const centreZ = 0.4;
          const centreY = 0.8;
          const character = world
            .spawn(
              { component: Transform, data: { pos: [centreX + walkRadius, centreY, centreZ] } },
              { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
              {
                component: Collider,
                data: {
                  shape: ColliderShapeValue.capsule,
                  radius: RADIUS,
                  halfHeight: HALF_HEIGHT,
                },
              },
            )
            .unwrap();
          const worn = world
            .spawn(
              { component: Transform, data: { pos: [-(RADIUS + 0.04), 0.45, 0] } },
              { component: ChildOf, data: { parent: character } },
              { component: Cloth, data: { asset: assets.create(denimCape()).unwrap() as never } },
              { component: Deformable, data: { enabled: true, windScale: 0.25 } },
            )
            .unwrap();

          let angle = 0;
          let maxInside = 0;
          const stepTicks = (ticks: number, speed: number, measure: boolean) => {
            for (let t = 0; t < ticks; t++) {
              if (speed !== 0) {
                angle += (speed / walkRadius) * (1 / 60);
                const yaw = -angle - Math.PI / 2;
                world
                  .set(character, Transform, {
                    pos: [
                      centreX + walkRadius * Math.cos(angle),
                      centreY,
                      centreZ + walkRadius * Math.sin(angle),
                    ],
                    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
                  })
                  .unwrap();
              }
              world.update(1 / 60);
              if (!measure) continue;
              const body = world.get(character, Transform).unwrap().pos;
              const particles = pw.getDeformableParticles?.(Number(worn as EntityHandle));
              if (!particles?.ok) throw new Error('cape is not simulated');
              const p = particles.value.positions;
              let inside = 0;
              for (let n = 0; n < p.length; n += 3) {
                const dx = (p[n] as number) - (body[0] as number);
                const dy = (p[n + 1] as number) - (body[1] as number);
                const dz = (p[n + 2] as number) - (body[2] as number);
                const along = Math.max(-HALF_HEIGHT, Math.min(HALF_HEIGHT, dy));
                if (Math.hypot(dx, dy - along, dz) < RADIUS - 0.01) inside += 1;
              }
              maxInside = Math.max(maxInside, inside);
            }
          };

          // Warm up with variable offset before the measured walk -> dash -> walk -> stop cycle.
          stepTicks(initTicks, 1.4, false);
          stepTicks(60, 1.4, true);
          stepTicks(90, 10, true);
          stepTicks(90, 1.4, true);
          stepTicks(120, 0, true);
          expect(maxInside, `initTicks=${initTicks}: cape nodes inside capsule`).toBe(0);
        } finally {
          teardown();
          pw.dispose();
        }
      }
    }, 60_000);
  });
});
