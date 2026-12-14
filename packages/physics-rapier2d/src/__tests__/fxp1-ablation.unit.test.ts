import { World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  PhysicsWorld2DResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRapier2DPhysicsWorld,
  registerPhysicsSystems2D,
} from '../rapier-physics-world-2d.js';
import { loadRapier2D } from '../wasm-loader.js';
import { activateTestPhysicsBackend, shouldRunNativePhysicsTests } from './support/dual-backend.js';

describe.runIf(shouldRunNativePhysicsTests())(
  'FXP1 2D Native boundary ablation, counters, capabilities & snapshot',
  () => {
    afterEach(() => {
      activateTestPhysicsBackend('wasm');
    });

    it('reduces 2D per-step FFI calls from O(N) in fine-grained mode to O(1) in fxp1 mode and supports snapshot/restore', async () => {
      activateTestPhysicsBackend('native');
      const R = await loadRapier2D();
      if ('code' in R) throw R;

      const runMode = (batchMode: 'fxp1' | 'fine-grained') => {
        const world = new World();
        world.components.register(Transform).unwrap();
        world.components.register(GlobalTransform).unwrap();
        registerPhysicsComponents(world);
        registerPropagateTransforms(world);

        const pw = createRapier2DPhysicsWorld(R, { batchMode, deterministic: true });
        world.insertResource(PhysicsWorld2DResource, pw);
        const teardown = registerPhysicsSystems2D(world);

        const bodies = [];
        for (let i = 0; i < 12; i++) {
          bodies.push(
            world
              .spawn(
                { component: Transform, data: { pos: [i * 1.2 - 6, 4, 0] } },
                { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
                { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.3 } },
              )
              .unwrap(),
          );
        }

        world.update(1 / 60).unwrap();
        pw.resetFfiCallCount();
        pw.raw.forEachRigidBody(
          (rb: { applyImpulse(v: { x: number; y: number }, wakeUp: boolean): void }) => {
            rb.applyImpulse({ x: 0.25, y: 0 }, true);
          },
        );
        world.update(1 / 60).unwrap();

        const stepCalls = pw.ffiCallCount;
        const poses = bodies.map((b) => Array.from(world.get(b, Transform).unwrap().pos));
        const caps = pw.getNativeCapabilities();
        const snap = pw.takeNativeSnapshot();
        world.update(1 / 60).unwrap();
        expect(pw.restoreNativeSnapshot(snap)).toBe(true);

        teardown();
        pw.dispose();
        return { stepCalls, poses, caps };
      };

      const batched = runMode('fxp1');
      const fine = runMode('fine-grained');
      expect(batched.caps.dim).toBe(2);
      expect(batched.caps.fxp1Version).toBe(1);
      expect(batched.caps.backend).not.toBe('wasm-rapier');
      expect(batched.stepCalls).toBe(1);
      expect(fine.stepCalls).toBeGreaterThanOrEqual(12);
      expect(batched.poses).toEqual(fine.poses);
    });
  },
);
