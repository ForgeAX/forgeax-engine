import { World } from '@forgeax/engine-ecs';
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
  Children,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { afterEach, describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { activateTestPhysicsBackend, shouldRunNativePhysicsTests } from './support/dual-backend.js';

describe.runIf(shouldRunNativePhysicsTests())(
  'FXP1 3D Native boundary ablation, counters, capabilities, snapshot & packed SoA poses',
  () => {
    afterEach(() => {
      activateTestPhysicsBackend('wasm');
    });

    it('reduces per-step FFI calls from O(N) in fine-grained mode to O(1) in fxp1 mode with identical results', async () => {
      activateTestPhysicsBackend('native');
      const R = await loadRapier3D();
      if ('code' in R) throw R;

      const runMode = (batchMode: 'fxp1' | 'fine-grained') => {
        const world = new World();
        world.components.register(Transform).unwrap();
        world.components.register(GlobalTransform).unwrap();
        registerPhysicsComponents(world);
        registerPropagateTransforms(world);

        const pw = createRapier3DPhysicsWorld(R, { batchMode, deterministic: true });
        world.insertResource(PhysicsWorldResource, pw);
        const teardown = registerPhysicsSystems(world);

        world
          .spawn(
            { component: Transform, data: { pos: [0, -1, 0] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.cuboid, halfExtents: [20, 1, 20] },
            },
          )
          .unwrap();

        const bodies = [];
        for (let i = 0; i < 16; i++) {
          bodies.push(
            world
              .spawn(
                {
                  component: Transform,
                  data: { pos: [(i % 4) * 1.5 - 2.25, 2 + Math.floor(i / 4) * 1.2, 0] },
                },
                { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
                { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.35 } },
              )
              .unwrap(),
          );
        }

        // Initial admission frame
        world.update(1 / 60).unwrap();
        pw.resetFfiCallCount();

        // Steady-state simulation frame with explicit impulses
        for (const b of bodies) {
          pw.applyBodyImpulse(Number(b), [0.5, 0, -0.25]).unwrap();
        }
        world.update(1 / 60).unwrap();
        const stepCalls = pw.ffiCallCount;
        const poses = bodies.map((b) => Array.from(world.get(b, Transform).unwrap().pos));
        const counters = { ...(pw.lastStepCounters ?? {}) };
        const caps = pw.getNativeCapabilities();

        teardown();
        pw.dispose();
        return { stepCalls, poses, counters, caps };
      };

      const batched = runMode('fxp1');
      const fine = runMode('fine-grained');

      expect(batched.caps.dim).toBe(3);
      expect(batched.caps.fxp1Version).toBe(1);
      expect(batched.caps.backend).not.toBe('wasm-rapier');
      expect(batched.stepCalls).toBe(1);
      expect(fine.stepCalls).toBeGreaterThanOrEqual(16);
      expect(Number(batched.counters.stepTotalMs)).toBeGreaterThanOrEqual(0);
      expect(batched.poses).toEqual(fine.poses);
    });

    it('supports deterministic takeNativeSnapshot/restoreNativeSnapshot and ChildOf local Transform projection', async () => {
      activateTestPhysicsBackend('native');
      const R = await loadRapier3D();
      if ('code' in R) throw R;

      const world = new World();
      for (const c of [Transform, GlobalTransform, ChildOf, Children]) {
        world.components.register(c).unwrap();
      }
      registerPhysicsComponents(world);
      registerPropagateTransforms(world);

      const pw = createRapier3DPhysicsWorld(R, { deterministic: true });
      world.insertResource(PhysicsWorldResource, pw);
      const teardown = registerPhysicsSystems(world);

      try {
        const parent = world.spawn({ component: Transform, data: { pos: [10, 5, -3] } }).unwrap();
        const child = world
          .spawn(
            { component: Transform, data: { pos: [0, 4, 0] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
            { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.25 } },
          )
          .unwrap();
        world.addChild(parent, child, ChildOf, {}).unwrap();

        for (let i = 0; i < 5; i++) world.update(1 / 60).unwrap();
        const snap = pw.takeNativeSnapshot();
        expect(snap.byteLength).toBeGreaterThan(32);

        for (let i = 0; i < 15; i++) world.update(1 / 60).unwrap();
        const afterPos = Array.from(world.get(child, Transform).unwrap().pos);
        expect(afterPos[1]).toBeLessThan(3.5);

        expect(pw.restoreNativeSnapshot(snap)).toBe(true);
        for (let i = 0; i < 15; i++) world.update(1 / 60).unwrap();
        const replayedPos = Array.from(world.get(child, Transform).unwrap().pos);
        expect(replayedPos).toEqual(afterPos);
      } finally {
        teardown();
        pw.dispose();
      }
    });
  },
);
