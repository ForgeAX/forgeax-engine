import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import { Deformable, PhysicsWorldResource, Wind } from '@forgeax/engine-physics';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

// Moving a deformable with its entity, and the World's `Wind`: a teleport must not whip the
// cloth, and wind must blow it without any game-side force loop.

import {
  Cloth,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';

describeDualBackend('deformable-motion', () => {
  /** With FORGEAX_MEASURE_DIR set, measured figures are also written there as evidence. */
  function report(name: string, data: unknown): void {
    const dir = process.env.FORGEAX_MEASURE_DIR;
    if (dir) writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  }

  const NU = 13;
  const NV = 9;

  /** A 1.2 m x 0.8 m sheet in the XY plane hanging below y = 0; `pin` chooses pinned nodes. */
  function flag(pin: (i: number, j: number) => boolean) {
    const rest: number[] = [];
    const triangles: number[] = [];
    const pinned: number[] = [];
    for (let j = 0; j < NV; j++)
      for (let i = 0; i < NU; i++) {
        rest.push((1.2 * i) / (NU - 1), (-0.8 * j) / (NV - 1), 0);
        if (pin(i, j)) pinned.push(j * NU + i);
        if (i < NU - 1 && j < NV - 1) {
          const a = j * NU + i;
          triangles.push(a, a + 1, a + NU + 1, a, a + NU + 1, a + NU);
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
    return {
      triangles,
      asset: bakeClothSurface('flag-display', mesh, rest, triangles, {
        pinnedNodes: pinned,
      }).unwrap(),
    };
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
    const spawn = (
      cloth: ReturnType<typeof flag>,
      pos: [number, number, number],
      deformable: Record<string, unknown> = {},
    ) =>
      world
        .spawn(
          { component: Transform, data: { pos } },
          { component: Cloth, data: { asset: assets.create(cloth.asset).unwrap() as never } },
          { component: Deformable, data: { enabled: true, ...deformable } },
        )
        .unwrap();
    const particles = (entity: EntityHandle) => {
      const snapshot = pw.getDeformableParticles?.(Number(entity));
      if (!snapshot?.ok) throw new Error('deformable particles unavailable');
      return snapshot.value;
    };
    const step = (seconds: number, each?: () => void) => {
      for (let i = 0; i < Math.round(seconds * 60); i++) {
        world.update(1 / 60);
        each?.();
      }
    };
    const peakSpeed = (entity: EntityHandle) => {
      const v = particles(entity).velocities;
      let peak = 0;
      for (let i = 0; i < v.length; i += 3)
        peak = Math.max(peak, Math.hypot(v[i] as number, v[i + 1] as number, v[i + 2] as number));
      return peak;
    };
    const edgeLengths = (entity: EntityHandle, triangles: readonly number[]) => {
      const p = particles(entity).positions;
      const out: number[] = [];
      for (let k = 0; k < triangles.length; k += 3)
        for (const [a, b] of [
          [triangles[k], triangles[k + 1]],
          [triangles[k + 1], triangles[k + 2]],
          [triangles[k + 2], triangles[k]],
        ] as [number, number][])
          out.push(
            Math.hypot(
              (p[a * 3] as number) - (p[b * 3] as number),
              (p[a * 3 + 1] as number) - (p[b * 3 + 1] as number),
              (p[a * 3 + 2] as number) - (p[b * 3 + 2] as number),
            ),
          );
      return out;
    };
    /** Mean position of the column of nodes farthest from the pole. */
    const freeEdge = (entity: EntityHandle) => {
      const p = particles(entity).positions;
      const mean = [0, 0, 0];
      for (let j = 0; j < NV; j++) {
        const o = (j * NU + NU - 1) * 3;
        for (let c = 0; c < 3; c++) mean[c] = (mean[c] as number) + (p[o + c] as number) / NV;
      }
      return mean as [number, number, number];
    };
    return {
      world,
      pw,
      spawn,
      particles,
      step,
      peakSpeed,
      edgeLengths,
      freeEdge,
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  /** Rest length of every triangle edge, in the order `edgeLengths` reports them. */
  function flagRestEdges(triangles: readonly number[]): number[] {
    const at = (n: number) => [(1.2 * (n % NU)) / (NU - 1), (-0.8 * Math.floor(n / NU)) / (NV - 1)];
    const out: number[] = [];
    for (let k = 0; k < triangles.length; k += 3)
      for (const [a, b] of [
        [triangles[k], triangles[k + 1]],
        [triangles[k + 1], triangles[k + 2]],
        [triangles[k + 2], triangles[k]],
      ] as [number, number][]) {
        const p = at(a) as [number, number];
        const q = at(b) as [number, number];
        out.push(Math.hypot(p[0] - q[0], p[1] - q[1]));
      }
    return out;
  }

  const topRow = (_i: number, j: number) => j === 0;
  const pole = (i: number) => i === 0;

  describe('deformable motion', () => {
    it('a 20 m Transform jump carries a resting cloth without disturbing it', async () => {
      const t = await setup();
      try {
        const cloth = flag(topRow);
        const entity = t.spawn(cloth, [0, 3, 0]);
        t.step(4);
        const rest = flagRestEdges(cloth.triangles);
        const overRest = () => {
          let most = 0;
          t.edgeLengths(entity, cloth.triangles).forEach((length, index) => {
            most = Math.max(most, length / (rest[index] as number) - 1);
          });
          return most;
        };
        const hanging = overRest();
        const shape = Float32Array.from(t.particles(entity).positions);

        t.world.set(entity, Transform, { pos: [20, 3, 0] }).unwrap();
        let peak = 0;
        let stretch = 0;
        let firstShift = Number.NaN;
        t.step(2, () => {
          const p = t.particles(entity).positions;
          if (Number.isNaN(firstShift))
            firstShift = (p[p.length - 3] as number) - (shape.at(-3) as number);
          peak = Math.max(peak, t.peakSpeed(entity));
          stretch = Math.max(stretch, overRest());
        });
        // The free corner arrived with the entity in the very first step.
        expect(firstShift).toBeGreaterThan(19.99);
        expect(firstShift).toBeLessThan(20.01);
        expect(peak, 'peak particle speed after the jump').toBeLessThan(5);
        report('resting-teleport', { hanging, stretch, peak });
        // Stretch is elongation beyond rest length; the jump must not add to what hanging causes.
        expect(stretch, 'largest edge stretch after the jump').toBeLessThan(0.05);
        expect(stretch - hanging, 'stretch added by the jump').toBeLessThan(0.01);
        // The rendered pose is in entity space, so it is unchanged by the jump.
        const local = t.world.get(entity, Transform).unwrap().pos;
        expect(local[0]).toBe(20);
      } finally {
        t.dispose();
      }
    });

    it('a 20 m jump of a cloth moving in wind adds no whip and no stretch', async () => {
      const t = await setup();
      try {
        const cloth = flag(pole);
        const entity = t.spawn(cloth, [0, 5, 0]);
        t.world.insertResource(Wind, { velocity: [7, 0, 2], turbulence: 0.4 });
        t.step(3);
        const rest = flagRestEdges(cloth.triangles);
        const observe = () => {
          let stretch = 0;
          t.edgeLengths(entity, cloth.triangles).forEach((length, index) => {
            stretch = Math.max(stretch, length / (rest[index] as number) - 1);
          });
          return { stretch, speed: t.peakSpeed(entity) };
        };
        let before = { stretch: 0, speed: 0 };
        t.step(1, () => {
          const o = observe();
          before = {
            stretch: Math.max(before.stretch, o.stretch),
            speed: Math.max(before.speed, o.speed),
          };
        });
        t.world.set(entity, Transform, { pos: [20, 5, 0] }).unwrap();
        let after = { stretch: 0, speed: 0 };
        t.step(1, () => {
          const o = observe();
          after = {
            stretch: Math.max(after.stretch, o.stretch),
            speed: Math.max(after.speed, o.speed),
          };
        });
        report('moving-teleport', { before, after });
        expect(before.speed).toBeGreaterThan(0.5);
        expect(after.speed - before.speed, 'added peak speed').toBeLessThan(5);
        expect(after.stretch - before.stretch, 'added stretch').toBeLessThan(0.05);
        expect(t.particles(entity).positions[0]).toBeCloseTo(20, 2);
      } finally {
        t.dispose();
      }
    });

    it('keep carries shape and velocity; reset returns to rest at the new pose', async () => {
      const t = await setup();
      try {
        const cloth = flag(topRow);
        const entity = t.spawn(cloth, [0, 3, 0]);
        t.world.insertResource(Wind, { velocity: [0, 0, 6] });
        t.step(3);
        const blown = Float32Array.from(t.particles(entity).positions);
        const blownZ = blown.at(-1) as number;
        expect(Math.abs(blownZ)).toBeGreaterThan(0.1);

        // A 1 m move is ordinary motion unless the game says it is a teleport.
        expect(t.pw.teleportDeformable?.(Number(entity), 'keep').ok).toBe(true);
        t.world.set(entity, Transform, { pos: [1, 3, 0] }).unwrap();
        t.step(1 / 60);
        const kept = t.particles(entity).positions;
        expect((kept.at(-3) as number) - (blown.at(-3) as number)).toBeGreaterThan(0.9);
        expect((kept.at(-3) as number) - (blown.at(-3) as number)).toBeLessThan(1.1);
        expect(Math.abs((kept.at(-1) as number) - blownZ)).toBeLessThan(0.1);
        expect(t.peakSpeed(entity)).toBeLessThan(5);

        t.world.removeResource(Wind);
        expect(t.pw.teleportDeformable?.(Number(entity), 'reset').ok).toBe(true);
        t.world.set(entity, Transform, { pos: [-2, 5, 1] }).unwrap();
        t.step(1 / 60);
        const reset = t.particles(entity);
        // The far bottom corner of the rest shape is at local (1.2, -0.8, 0).
        expect(reset.positions.at(-3)).toBeCloseTo(-0.8, 1);
        expect(reset.positions.at(-2)).toBeCloseTo(4.2, 1);
        expect(reset.positions.at(-1)).toBeCloseTo(1, 1);
        expect(t.peakSpeed(entity)).toBeLessThan(0.5);

        expect(t.pw.teleportDeformable?.(987654, 'keep').ok).toBe(false);
      } finally {
        t.dispose();
      }
    });

    it('a cloth with nothing pinned moves with its Transform and keeps falling', async () => {
      const t = await setup();
      try {
        const cloth = flag(() => false);
        const entity = t.spawn(cloth, [0, 30, 0]);
        t.step(0.5);
        const before = t.particles(entity);
        const x = before.positions[0] as number;
        const y = before.positions[1] as number;
        const fall = before.velocities[1] as number;
        expect(fall).toBeLessThan(-2);
        t.world.set(entity, Transform, { pos: [1.5, 30, 0] }).unwrap();
        t.step(1 / 60);
        const after = t.particles(entity);
        expect((after.positions[0] as number) - x).toBeCloseTo(1.5, 1);
        expect((after.positions[1] as number) - y).toBeLessThan(0);
        expect((after.positions[1] as number) - y).toBeGreaterThan(-0.3);
        expect(after.velocities[1] as number).toBeLessThan(fall + 0.5);
      } finally {
        t.dispose();
      }
    });

    it('the Wind resource flies a flag, windScale shelters one, and still air lets it hang', async () => {
      const t = await setup();
      try {
        const cloth = flag(pole);
        const flying = t.spawn(cloth, [0, 5, 0]);
        const sheltered = t.spawn(cloth, [0, 5, 4], { windScale: 0 });
        t.step(4);
        const calm = t.freeEdge(flying);
        // Without wind the flag hangs from its pole: the free edge is well below the top.
        expect(calm[1]).toBeLessThan(4.3);

        const wind = { velocity: [9, 0, 0] as [number, number, number], turbulence: 0.3 };
        t.world.insertResource(Wind, wind);
        let lift = 0;
        let reach = 0;
        t.step(6, () => {
          const edge = t.freeEdge(flying);
          lift = Math.max(lift, edge[1]);
          reach = Math.max(reach, edge[0]);
        });
        report('wind', { calm, reach, lift });
        expect(reach, 'free edge streams downwind').toBeGreaterThan(0.9);
        expect(lift, 'free edge rises toward the pole height').toBeGreaterThan(calm[1] + 0.25);

        // Wind from the side pushes the flag sideways.
        wind.velocity = [0, 0, 9];
        wind.turbulence = 0;
        t.step(4);
        const sideWindSpeed = t.peakSpeed(flying);
        expect(t.freeEdge(flying)[2]).toBeGreaterThan(0.3);
        // The sheltered flag at z = 4 felt none of it: still hanging in its own plane.
        const shelteredEdge = t.freeEdge(sheltered);
        expect(shelteredEdge[1]).toBeLessThan(4.3);
        expect(Math.abs(shelteredEdge[2] - 4)).toBeLessThan(0.02);

        // Still air: the flag hangs again and comes to rest.
        wind.velocity = [0, 0, 0];
        const calming: number[] = [];
        for (let second = 0; second < 10; second++) {
          t.step(1);
          calming.push(Math.round(t.peakSpeed(flying) * 1000) / 1000);
        }
        report('wind-calming', { peakSpeedEachSecond: calming, sideWindSpeed });
        const settled = t.freeEdge(flying);
        // Shear stiffness holds part of the sheet up: it drops well below where it flew.
        expect(settled[1]).toBeLessThan(lift - 0.3);
        // Still air is drag alone: within ten seconds the flag hangs at rest.
        expect(calming.at(-1) as number).toBeLessThan(0.3);
      } finally {
        t.dispose();
      }
    });
  });
});
