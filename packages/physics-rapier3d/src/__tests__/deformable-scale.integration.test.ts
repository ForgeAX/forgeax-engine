// Steady-state cost of many deformables. As a test it holds generous regression bounds; with
// FORGEAX_MEASURE_OUT set it also writes the measured figures there for a perf-queue run.

import { writeFileSync } from 'node:fs';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import { Deformable, PhysicsWorldResource, Wind } from '@forgeax/engine-physics';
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

describeDualBackend('deformable-scale', () => {
  const FLAGS = 32;
  const NU = 17;
  const NV = 9;

  function flagAsset() {
    const rest: number[] = [];
    const triangles: number[] = [];
    const pinned: number[] = [];
    for (let j = 0; j < NV; j++)
      for (let i = 0; i < NU; i++) {
        rest.push((1.2 * i) / (NU - 1), (-0.8 * j) / (NV - 1), 0);
        // Hung from the top edge like a banner, so it comes to rest quickly once the wind stops.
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
        normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 1 : 0)),
        tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
          k % 4 === 0 || k % 4 === 3 ? 1 : 0,
        ),
        uv: Float32Array.from({ length: count * 2 }, () => 0),
      },
      indices: Uint16Array.from(triangles),
    })
      .build()
      .unwrap();
    return bakeClothSurface('flag-display', mesh, rest, triangles, {
      pinnedNodes: pinned,
    }).unwrap();
  }

  async function scene(flags: number) {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const component of [Transform, GlobalTransform, Cloth, Flesh])
      world.components.register(component).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    const asset = flags > 0 ? assets.create(flagAsset()).unwrap() : undefined;
    const entities = Array.from({ length: flags }, (_, index) =>
      world
        .spawn(
          { component: Transform, data: { pos: [(index % 8) * 2, 3, Math.floor(index / 8) * 2] } },
          { component: Cloth, data: { asset: asset as never } },
          { component: Deformable, data: { enabled: true } },
        )
        .unwrap(),
    );
    return {
      world,
      pw,
      entities,
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  /** Times `steps` fixed updates; heap growth between consecutive steps estimates allocation. */
  function measure(world: World, steps: number) {
    const times = new Float64Array(steps);
    let allocated = 0;
    let heap = process.memoryUsage().heapUsed;
    for (let i = 0; i < steps; i++) {
      const t0 = performance.now();
      world.update(1 / 60);
      times[i] = performance.now() - t0;
      const now = process.memoryUsage().heapUsed;
      if (now > heap) allocated += now - heap;
      heap = now;
    }
    const sorted = Array.from(times).sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(steps - 1, Math.floor(q * steps))] as number;
    const round = (v: number) => Math.round(v * 1000) / 1000;
    return {
      medianMs: round(at(0.5)),
      p95Ms: round(at(0.95)),
      maxMs: round(sorted[steps - 1] as number),
      bytesPerStep: Math.round(allocated / steps),
    };
  }

  describe('deformable scale', () => {
    it('32 flags of 153 nodes: cost in wind and cost at rest', async () => {
      const empty = await scene(0);
      const flags = await scene(FLAGS);
      try {
        for (let i = 0; i < 120; i++) empty.world.update(1 / 60);
        const baseline = measure(empty.world, 600);

        // In wind every flag is awake and moving.
        flags.world.insertResource(Wind, { velocity: [6, 0, 1.5], turbulence: 0.3 });
        for (let i = 0; i < 240; i++) flags.world.update(1 / 60);
        const windy = measure(flags.world, 600);
        const moving = flags.entities.filter((entity) => {
          const particles = flags.pw.getDeformableParticles?.(Number(entity));
          if (!particles?.ok) return false;
          let peak = 0;
          for (const v of particles.value.velocities) peak = Math.max(peak, Math.abs(v));
          return peak > 0.05;
        }).length;

        // With no air at all every flag settles and sleeps.
        flags.world.removeResource(Wind);
        for (let i = 0; i < 900; i++) flags.world.update(1 / 60);
        const sequences = flags.entities.map(
          (entity) => flags.world.get(entity, Cloth).unwrap().sequence,
        );
        const asleep = measure(flags.world, 600);
        const rewritten = flags.entities.filter(
          (entity, index) => flags.world.get(entity, Cloth).unwrap().sequence !== sequences[index],
        ).length;

        const report = {
          flags: FLAGS,
          nodesPerFlag: NU * NV,
          emptyWorld: baseline,
          inWind: windy,
          asleep,
          addedInWindMs: Math.round((windy.medianMs - baseline.medianMs) * 1000) / 1000,
          addedAsleepMs: Math.round((asleep.medianMs - baseline.medianMs) * 1000) / 1000,
          bytesPerInstancePerStepInWind: Math.round(
            (windy.bytesPerStep - baseline.bytesPerStep) / FLAGS,
          ),
          bytesPerInstancePerStepAsleep: Math.round(
            (asleep.bytesPerStep - baseline.bytesPerStep) / FLAGS,
          ),
          flagsMovingInWind: moving,
          posesRewrittenWhileAsleep: rewritten,
        };
        const out = process.env.FORGEAX_MEASURE_OUT;
        if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

        expect(moving).toBe(FLAGS);
        // A sleeping cloth publishes no pose, so the renderer has nothing to upload.
        expect(rewritten).toBe(0);
        // Regression bounds for a loaded CI machine; the reported targets are tighter.
        expect(report.addedInWindMs).toBeLessThan(40);
        expect(report.addedAsleepMs).toBeLessThan(2);
      } finally {
        empty.dispose();
        flags.dispose();
      }
    }, 120000);
  });
});
