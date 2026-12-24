import { defineSystem, FixedTime, FixedUpdate, World } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import {
  GlobalTransform,
  PropagateTransformsFixed,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { expect, it, vi } from 'vitest';
import {
  PhysicsStepSimulation,
  PhysicsSyncBackend,
  registerPhysicsSystems,
} from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

const DT = 1 / 60;
const QUAT_Y_UP: [number, number, number, number] = [0, 0, 0, 1];
// -90 deg around Z maps local +Y to world +X.
const QUAT_X_UP: [number, number, number, number] = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];

function quatFromZ(radians: number): [number, number, number, number] {
  return [0, 0, Math.sin(radians / 2), Math.cos(radians / 2)];
}

describeDualBackend('character-custom-up', () => {
  async function createFixture() {
    const rapier = await loadRapier3D();
    if ('code' in rapier) throw rapier;
    const world = new World({ time: { fixedDeltaSeconds: DT, maxStepsPerUpdate: 1 } });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    registerPhysicsComponents(world);
    const physics = createRapier3DPhysicsWorld(rapier);
    const movement: PhysicsWorld = physics;
    world.insertResource(PhysicsWorldResource, physics);
    const releaseScene = registerPropagateTransforms(world);
    const releasePhysics = registerPhysicsSystems(world);

    const spawnBox = (
      pos: [number, number, number],
      halfExtents: [number, number, number],
      options?: {
        type?: number;
        quat?: [number, number, number, number];
        gravityScale?: number;
        mass?: number;
        friction?: number;
      },
    ) =>
      world
        .spawn(
          { component: Transform, data: { pos, quat: options?.quat ?? QUAT_Y_UP } },
          {
            component: RigidBody,
            data: {
              type: options?.type ?? RigidBodyTypeValue.static,
              gravityScale: options?.gravityScale ?? 0,
              mass: options?.mass ?? 1,
            },
          },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.cuboid,
              halfExtents,
              friction: options?.friction ?? 0.5,
              restitution: 0,
            },
          },
        )
        .unwrap();

    const spawnCharacter = (
      pos: [number, number, number],
      options?: {
        quat?: [number, number, number, number];
        radius?: number;
        halfHeight?: number;
        offset?: number;
        maxSlopeClimbDeg?: number;
        minSlopeSlideDeg?: number;
        autoStepMaxHeight?: number;
        autoStepMinWidth?: number;
        snapToGroundDist?: number;
      },
    ) =>
      world
        .spawn(
          { component: Transform, data: { pos, quat: options?.quat ?? QUAT_Y_UP } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.capsule,
              radius: options?.radius ?? 0.3,
              halfHeight: options?.halfHeight ?? 0.5,
            },
          },
          {
            component: CharacterController,
            data: {
              offset: options?.offset ?? 0.01,
              maxSlopeClimbDeg: options?.maxSlopeClimbDeg ?? 45,
              minSlopeSlideDeg: options?.minSlopeSlideDeg ?? 30,
              autoStepMaxHeight: options?.autoStepMaxHeight ?? 0.3,
              autoStepMinWidth: options?.autoStepMinWidth ?? 0.2,
              snapToGroundDist: options?.snapToGroundDist ?? 0.2,
            },
          },
        )
        .unwrap();

    return {
      rapier,
      world,
      physics,
      movement,
      spawnBox,
      spawnCharacter,
      step: () => world.update(DT).unwrap(),
      dispose() {
        releasePhysics();
        releaseScene();
        physics.dispose();
      },
    };
  }

  it('grounds and steps a Y-up floor character and an X-up wall character in the same World and fixed tick', async () => {
    const f = await createFixture();
    try {
      // Y-up floor (top at y = 0) with a 0.2m step protruding in +Y at x in [0.5, 2.5].
      f.spawnBox([0, -0.5, 0], [5, 0.5, 5]);
      f.spawnBox([1.5, 0.1, 0], [1.0, 0.1, 5]);

      // X-up wall (+X face at x = 10.5) with a 0.2m step protruding in +X at y in [0.5, 2.5].
      f.spawnBox([10, 0, 0], [0.5, 5, 5]);
      f.spawnBox([10.6, 1.5, 0], [0.1, 1.0, 5]);

      const charY = f.spawnCharacter([0, 0.81, 0], { quat: QUAT_Y_UP });
      const charX = f.spawnCharacter([11.31, 0, 0], { quat: QUAT_X_UP });

      const lastAppliedY: number[] = [];
      const lastAppliedX: number[] = [];

      const driver = defineSystem({
        name: 'test-dual-up-same-tick',
        after: [PhysicsSyncBackend],
        before: [PhysicsStepSimulation],
        queries: [],
        fn() {
          if (!f.physics.hasBody(charY) || !f.physics.hasBody(charX)) return;
          // Default Y-up (omitted options.up) vs unnormalized X-up [3, 0, 0] in the same fixed tick.
          const dy = f.movement.moveAndSlide(charY, vec3.create(0.05, -0.05, 0));
          const dx = f.movement.moveAndSlide(charX, vec3.create(-0.05, 0.05, 0), { up: [3, 0, 0] });
          lastAppliedY.splice(0, lastAppliedY.length, dy[0] ?? 0, dy[1] ?? 0, dy[2] ?? 0);
          lastAppliedX.splice(0, lastAppliedX.length, dx[0] ?? 0, dx[1] ?? 0, dx[2] ?? 0);
        },
      });
      f.world.addSystem(FixedUpdate, driver).unwrap();

      try {
        for (let i = 0; i < 30; i++) f.step();

        expect(f.world.get(charY, CharacterController).unwrap().grounded).toBe(true);
        expect(f.world.get(charX, CharacterController).unwrap().grounded).toBe(true);

        const posY = f.world.get(charY, Transform).unwrap().pos;
        const posX = f.world.get(charX, Transform).unwrap().pos;
        const motionY = f.physics.getBodyMotion(charY).unwrap();
        const motionX = f.physics.getBodyMotion(charX).unwrap();

        // Both stepped cleanly onto their 0.2m raised ledge along their respective up axis.
        expect(posY[0]).toBeGreaterThan(1.0);
        expect(posY[1]).toBeCloseTo(1.01, 1);
        expect(posX[1]).toBeGreaterThan(1.0);
        expect(posX[0]).toBeCloseTo(11.51, 1);

        // Visible Transform pose matches committed native body pose.
        expect(posY[1]).toBeCloseTo(motionY.position[1], 4);
        expect(posX[0]).toBeCloseTo(motionX.position[0], 4);
        expect(motionX.rotation[2]).toBeCloseTo(QUAT_X_UP[2], 4);
        expect(motionX.rotation[3]).toBeCloseTo(QUAT_X_UP[3], 4);

        // Tangential forward progress matches between default Y-up and custom X-up.
        expect(lastAppliedY[0]).toBeCloseTo(lastAppliedX[1] ?? 0, 3);
      } finally {
        f.world.removeSystem(FixedUpdate, driver).unwrap();
      }
    } finally {
      f.dispose();
    }
  });

  it('handles Y -> X -> Y transitions on one character and restores default Y-up on reused controllers', async () => {
    const f = await createFixture();
    try {
      // Y-up floor at y = 0.
      f.spawnBox([0, -0.5, 0], [5, 0.5, 5]);
      // X-up wall at x = 10.5.
      f.spawnBox([10, 0, 0], [0.5, 5, 5]);

      const actor = f.spawnCharacter([0, 0.81, 0], { quat: QUAT_Y_UP });
      f.step();

      // Phase 1: default Y-up on floor.
      f.movement.moveAndSlide(actor, vec3.create(0.05, -0.05, 0));
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
      expect(f.physics.kccCache.size).toBe(1);

      // Phase 2: transition to X-up wall (rotate Transform.quat + teleport near wall).
      f.physics.teleport(actor, vec3.create(11.31, 0, 0));
      f.world.set(actor, Transform, { quat: QUAT_X_UP }).unwrap();
      f.step();
      // Verify physicsSyncBackend aligned the native body rotation without touching position.
      const xMotion = f.physics.getBodyMotion(actor).unwrap();
      expect(xMotion.position[0]).toBeCloseTo(11.31, 3);
      expect(xMotion.rotation[2]).toBeCloseTo(QUAT_X_UP[2], 4);
      expect(xMotion.rotation[3]).toBeCloseTo(QUAT_X_UP[3], 4);

      f.movement.moveAndSlide(actor, vec3.create(-0.05, 0.05, 0), { up: vec3.create(1, 0, 0) });
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
      expect(f.physics.kccCache.size).toBe(1);

      // Calling moveAndSlide against the X-up wall with OMITTED options.up must restore default Y-up,
      // so the X-up wall is NO LONGER classified as ground (no stale custom-up leak on reused KCC).
      f.movement.moveAndSlide(actor, vec3.create(-0.05, 0, 0));
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(false);

      // Phase 3: transition back to Y-up floor with omitted options.up.
      f.physics.teleport(actor, vec3.create(0, 0.81, 0));
      f.world.set(actor, Transform, { quat: QUAT_Y_UP }).unwrap();
      f.step();
      const yMotion = f.physics.getBodyMotion(actor).unwrap();
      expect(yMotion.rotation[3]).toBeCloseTo(1, 4);

      f.movement.moveAndSlide(actor, vec3.create(0.05, -0.05, 0));
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
      expect(f.world.get(actor, Transform).unwrap().pos[1]).toBeCloseTo(0.81, 2);
    } finally {
      f.dispose();
    }
  });

  it('rejects zero, near-zero, non-finite and malformed up vectors before creating or mutating state', async () => {
    const f = await createFixture();
    try {
      const actor = f.spawnCharacter([0, 1, 0]);
      f.step();
      const beforeMotion = f.physics.getBodyMotion(actor).unwrap();
      const beforeGrounded = f.world.get(actor, CharacterController).unwrap().grounded;
      const beforeTimestep = f.physics.raw.timestep;

      const setUpSpy = vi.spyOn(f.rapier.KinematicCharacterController.prototype, 'setUp');
      const computeSpy = vi.spyOn(
        f.rapier.KinematicCharacterController.prototype,
        'computeColliderMovement',
      );
      try {
        const invalidUps: unknown[] = [
          [0, 0, 0],
          vec3.create(0, 0, 0),
          [1e-12, 0, 0],
          [Number.NaN, 1, 0],
          [Number.POSITIVE_INFINITY, 0, 0],
          [0, Number.NEGATIVE_INFINITY, 0],
          [1, 0],
          [1, 0, 0, 0],
          null,
          'up',
          { x: 0, y: 1, z: 0 },
        ];
        for (const badUp of invalidUps) {
          expect(() =>
            Reflect.apply(f.movement.moveAndSlide, f.physics, [
              actor,
              vec3.create(0, -0.1, 0),
              { up: badUp },
            ]),
          ).toThrowError(
            expect.objectContaining({
              code: 'invalid-body-config',
              detail: expect.objectContaining({ field: 'up' }),
            }),
          );
        }
        // Also reject invalid up combined with frozen bodyMotion before mutating anything.
        expect(() =>
          Reflect.apply(f.movement.moveAndSlide, f.physics, [
            actor,
            vec3.create(0, -0.1, 0),
            { bodyMotion: 'frozen', up: [0, 0, 0] },
          ]),
        ).toThrowError(
          expect.objectContaining({
            code: 'invalid-body-config',
            detail: expect.objectContaining({ field: 'up' }),
          }),
        );

        expect(setUpSpy).not.toHaveBeenCalled();
        expect(computeSpy).not.toHaveBeenCalled();
        expect(f.physics.kccCache.size).toBe(0);
        expect(f.physics.getBodyMotion(actor).unwrap()).toEqual(beforeMotion);
        expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(beforeGrounded);
        expect(f.physics.raw.timestep).toBe(beforeTimestep);
      } finally {
        setUpSpy.mockRestore();
        computeSpy.mockRestore();
      }

      // Valid custom up still works cleanly with frozen policy too.
      f.spawnBox([10, 0, 0], [0.5, 5, 5]);
      f.physics.teleport(actor, vec3.create(11.31, 0, 0));
      f.world.set(actor, Transform, { quat: QUAT_X_UP }).unwrap();
      f.step();
      f.movement.moveAndSlide(actor, vec3.create(-0.05, 0.02, 0), {
        bodyMotion: 'frozen',
        up: [1, 0, 0],
      });
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it('respects walkable vs steep slope boundaries relative to custom up and matches default Y-up', async () => {
    const f = await createFixture();
    try {
      const gentleRad = (25 * Math.PI) / 180;
      const steepRad = (60 * Math.PI) / 180;

      // Default Y-up gentle ramp (25 deg) at origin: top surface rises in +Y as +X increases.
      f.spawnBox([0, -0.5, 0], [8, 0.5, 3], { quat: quatFromZ(gentleRad) });
      // Custom X-up gentle ramp (25 deg relative to +X) shifted to z = 20:
      // Rotate Y-up ramp by -90 deg around Z -> local +Y maps to +X, local +X maps to -Y.
      // Let's use -90 deg + gentleRad so local +Y tilts 25 deg from +X toward +Y (surface rises in +X as -Y increases).
      const xGentleQuat = quatFromZ(-Math.PI / 2 + gentleRad);
      f.spawnBox([0, 0, 20], [8, 0.5, 3], { quat: xGentleQuat });

      // Custom X-up steep ramp (60 deg relative to +X) shifted to z = 40.
      const xSteepQuat = quatFromZ(-Math.PI / 2 + steepRad);
      f.spawnBox([0, 0, 40], [8, 0.5, 3], { quat: xSteepQuat });

      // Place each character offset along its ramp normal by 0.5 (box halfHeight) + 0.81 (capsule) = 1.31.
      const yGentle = f.spawnCharacter(
        [-1.31 * Math.sin(gentleRad), -0.5 + 1.31 * Math.cos(gentleRad), 0],
        {
          quat: QUAT_Y_UP,
          maxSlopeClimbDeg: 45,
          minSlopeSlideDeg: 30,
          autoStepMaxHeight: 0,
        },
      );

      // Normal of xGentleQuat (angle = -90 + gentleRad): (-sin(a), cos(a), 0) = (cos(g), sin(g), 0)
      const xGentle = f.spawnCharacter(
        [1.31 * Math.cos(gentleRad), 1.31 * Math.sin(gentleRad), 20],
        {
          quat: QUAT_X_UP,
          maxSlopeClimbDeg: 45,
          minSlopeSlideDeg: 30,
          autoStepMaxHeight: 0,
        },
      );

      // Normal of xSteepQuat (angle = -90 + steepRad): (cos(s), sin(s), 0)
      const xSteep = f.spawnCharacter([1.31 * Math.cos(steepRad), 1.31 * Math.sin(steepRad), 40], {
        quat: QUAT_X_UP,
        maxSlopeClimbDeg: 45,
        minSlopeSlideDeg: 30,
        autoStepMaxHeight: 0,
      });

      f.step();

      const startYGentle = Array.from(f.world.get(yGentle, Transform).unwrap().pos);
      const startXGentle = Array.from(f.world.get(xGentle, Transform).unwrap().pos);
      const startXSteep = Array.from(f.world.get(xSteep, Transform).unwrap().pos);

      for (let i = 0; i < 20; i++) {
        // Walk uphill along +X with -Y gravity on Y-up gentle ramp.
        f.movement.moveAndSlide(yGentle, vec3.create(0.08, -0.02, 0));
        // Equivalent rotated move: uphill along -Y with -X gravity on X-up gentle ramp.
        f.movement.moveAndSlide(xGentle, vec3.create(-0.02, -0.08, 0), { up: [1, 0, 0] });
        // Same uphill attempt against 60 deg steep X-up ramp (> maxSlopeClimbDeg 45).
        f.movement.moveAndSlide(xSteep, vec3.create(-0.02, -0.08, 0), { up: [1, 0, 0] });
      }

      const endYGentle = f.world.get(yGentle, Transform).unwrap().pos;
      const endXGentle = f.world.get(xGentle, Transform).unwrap().pos;
      const endXSteep = f.world.get(xSteep, Transform).unwrap().pos;

      const yClimb = (endYGentle[1] ?? 0) - (startYGentle[1] ?? 0);
      const xClimb = (endXGentle[0] ?? 0) - (startXGentle[0] ?? 0);
      const xSteepClimb = (endXSteep[0] ?? 0) - (startXSteep[0] ?? 0);

      // Gentle 25 deg ramp climbs smoothly in both Y-up and X-up with matched climb height.
      expect(yClimb).toBeGreaterThan(0.4);
      expect(xClimb).toBeGreaterThan(0.4);
      expect(xClimb).toBeCloseTo(yClimb, 2);
      expect(f.world.get(yGentle, CharacterController).unwrap().grounded).toBe(true);
      expect(f.world.get(xGentle, CharacterController).unwrap().grounded).toBe(true);

      // Steep 60 deg ramp blocks uphill climbing relative to X-up.
      expect(xSteepClimb).toBeLessThan(0.05);
    } finally {
      f.dispose();
    }
  });

  it('carries a custom-up character on a reversing moving support and supports jumping along local up', async () => {
    const f = await createFixture();
    try {
      // Moving vertical wall: +X face at x = 0.25, moves sinusoidally in Y (tangential) and X (normal).
      const support = f.spawnBox([0, 0, 0], [0.25, 3, 3], { type: RigidBodyTypeValue.kinematic });
      const actor = f.spawnCharacter([1.06, 0, 0], { quat: QUAT_X_UP });

      let tick = 0;
      let upVelocity = 0;
      let jumpQueued = false;

      const moveSupport = defineSystem({
        name: 'test-xup-moving-support',
        before: [PropagateTransformsFixed],
        queries: [],
        fn() {
          tick++;
          const y = 0.6 * Math.sin(tick / 60);
          const x = 0.1 * Math.sin(tick / 90);
          f.world.set(support, Transform, { pos: [x, y, 0] }).unwrap();
        },
      });
      const moveActor = defineSystem({
        name: 'test-xup-moving-actor',
        after: [PhysicsSyncBackend],
        before: [PhysicsStepSimulation],
        queries: [],
        fn() {
          if (!f.physics.hasBody(actor)) return;
          const dt = f.world.getResource(FixedTime).delta;
          if (jumpQueued) {
            upVelocity = 4;
            jumpQueued = false;
          } else if (f.world.get(actor, CharacterController).unwrap().grounded) {
            upVelocity = 0;
          }
          // Radial/wall gravity along -X.
          upVelocity -= 9.81 * dt;
          f.movement.moveAndSlide(actor, vec3.create(upVelocity * dt, 0, 0), { up: [1, 0, 0] });
        },
      });

      f.world.addSystem(FixedUpdate, moveSupport).unwrap();
      f.world.addSystem(FixedUpdate, moveActor).unwrap();

      try {
        let tangentialOffset: number | undefined;
        let sawPositiveY = false;
        let sawNegativeY = false;

        // Run through multiple full reversals of the support wall.
        for (let frame = 0; frame < 420; frame++) {
          f.step();
          if (tick < 15) continue;
          const p = f.world.get(actor, Transform).unwrap().pos;
          const s = f.world.get(support, Transform).unwrap().pos;
          if ((s[1] ?? 0) > 0.4) sawPositiveY = true;
          if ((s[1] ?? 0) < -0.4) sawNegativeY = true;
          tangentialOffset ??= (p[1] ?? 0) - (s[1] ?? 0);
          expect(Math.abs((p[1] ?? 0) - (s[1] ?? 0) - tangentialOffset)).toBeLessThan(0.025);
          expect(Math.abs((p[0] ?? 0) - (s[0] ?? 0) - 1.06)).toBeLessThan(0.015);
        }
        expect(sawPositiveY).toBe(true);
        expect(sawNegativeY).toBe(true);

        // Jump along +X (local up): detaches, clears wall, stops inheriting tangential carry, then lands.
        const standingX = f.world.get(actor, Transform).unwrap().pos[0] ?? 0;
        jumpQueued = true;
        for (let frame = 0; frame < 6; frame++) f.step();
        expect(f.world.get(actor, Transform).unwrap().pos[0]).toBeGreaterThan(standingX + 0.2);
        expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(false);

        const airborneY = f.world.get(actor, Transform).unwrap().pos[1] ?? 0;
        for (let frame = 0; frame < 10; frame++) f.step();
        expect(f.world.get(actor, Transform).unwrap().pos[1]).toBeCloseTo(airborneY, 3);

        for (let frame = 0; frame < 70; frame++) f.step();
        expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
      } finally {
        f.world.removeSystem(FixedUpdate, moveActor).unwrap();
        f.world.removeSystem(FixedUpdate, moveSupport).unwrap();
      }
    } finally {
      f.dispose();
    }
  });

  it('supports crouching (collider resize) under a low ceiling relative to custom up', async () => {
    const f = await createFixture();
    try {
      // X-up wall with +X face at x = 0.
      f.spawnBox([-0.5, 0, 0], [0.5, 6, 3]);
      // Low overhang parallel to the wall at y in [1.0, 3.0]: inner face at x = 1.25.
      // Standing capsule (radius 0.3 + halfHeight 0.5 -> total height 1.6m) needs x up to 1.61 -> blocked!
      // Crouched capsule (radius 0.3 + halfHeight 0.2 -> total height 1.0m) needs x up to 1.01 -> fits!
      f.spawnBox([1.75, 2.0, 0], [0.5, 1.0, 3]);

      const actor = f.spawnCharacter([0.81, 0, 0], {
        quat: QUAT_X_UP,
        radius: 0.3,
        halfHeight: 0.5,
        autoStepMaxHeight: 0,
      });
      f.step();

      // Standing: blocked before entering the overhang (y < 1.0).
      for (let i = 0; i < 30; i++) {
        f.movement.moveAndSlide(actor, vec3.create(-0.04, 0.08, 0), { up: [1, 0, 0] });
      }
      const blockedY = f.world.get(actor, Transform).unwrap().pos[1] ?? 0;
      expect(blockedY).toBeLessThan(0.85);
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);

      // Crouch: shorten capsule halfHeight to 0.2 and shift center toward wall so feet stay near x = 0.
      f.world.set(actor, Collider, { halfHeight: 0.2 }).unwrap();
      f.step();
      // Pull down onto the wall then walk under the overhang.
      f.movement.moveAndSlide(actor, vec3.create(-0.4, 0, 0), { up: [1, 0, 0] });
      for (let i = 0; i < 40; i++) {
        f.movement.moveAndSlide(actor, vec3.create(-0.04, 0.08, 0), { up: [1, 0, 0] });
      }
      const crouchedPos = f.world.get(actor, Transform).unwrap().pos;
      expect(crouchedPos[1]).toBeGreaterThan(2.0);
      expect(crouchedPos[0]).toBeCloseTo(0.51, 2);
      expect(f.world.get(actor, CharacterController).unwrap().grounded).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it('matches crate pushing impulse and character displacement between default Y-up and custom X-up', async () => {
    const f = await createFixture();
    try {
      // Scene A (Y-up at z = 0): floor at y = 0, character walking +X into dynamic crate.
      f.spawnBox([0, -0.5, 0], [5, 0.5, 2], { friction: 0 });
      const charY = f.spawnCharacter([-1.0, 0.81, 0], {
        quat: QUAT_Y_UP,
        autoStepMaxHeight: 0,
        snapToGroundDist: 0,
      });
      const crateY = f.spawnBox([0, 0.41, 0], [0.4, 0.4, 0.4], {
        type: RigidBodyTypeValue.dynamic,
        mass: 1,
        gravityScale: 0,
        friction: 0,
      });

      // Scene B (X-up at z = 20): wall at x = 0, character walking +Y into dynamic crate.
      f.spawnBox([-0.5, 0, 20], [0.5, 5, 2], { friction: 0 });
      const charX = f.spawnCharacter([0.81, -1.0, 20], {
        quat: QUAT_X_UP,
        autoStepMaxHeight: 0,
        snapToGroundDist: 0,
      });
      const crateX = f.spawnBox([0.41, 0, 20], [0.4, 0.4, 0.4], {
        type: RigidBodyTypeValue.dynamic,
        mass: 1,
        gravityScale: 0,
        friction: 0,
      });

      f.step();

      // Suppressing impulses with custom up leaves crateX untouched while still resolving collision.
      const beforeCrateX = f.physics.getBodyMotion(crateX).unwrap();
      f.movement.moveAndSlide(charX, vec3.create(-0.02, 0.8, 0), {
        up: [1, 0, 0],
        applyImpulsesToDynamicBodies: false,
      });
      expect(f.physics.getBodyMotion(crateX).unwrap()).toEqual(beforeCrateX);
      expect(f.world.get(charX, CharacterController).unwrap().grounded).toBe(true);

      // Reset charX back to start and compare live pushing parity with default Y-up.
      f.physics.teleport(charX, vec3.create(0.81, -1.0, 20));
      f.step();

      const driver = defineSystem({
        name: 'test-push-parity',
        after: [PhysicsSyncBackend],
        before: [PhysicsStepSimulation],
        queries: [],
        fn() {
          f.movement.moveAndSlide(charY, vec3.create(2 / 60, -0.02, 0));
          f.movement.moveAndSlide(charX, vec3.create(-0.02, 2 / 60, 0), { up: [1, 0, 0] });
        },
      });
      f.world.addSystem(FixedUpdate, driver).unwrap();

      try {
        for (let frame = 0; frame < 60; frame++) f.step();
        const posCharY = f.world.get(charY, Transform).unwrap().pos;
        const posCharX = f.world.get(charX, Transform).unwrap().pos;
        const posCrateY = f.world.get(crateY, Transform).unwrap().pos;
        const posCrateX = f.world.get(crateX, Transform).unwrap().pos;

        expect(posCrateY[0]).toBeGreaterThan(0.3);
        expect(posCrateX[1]).toBeGreaterThan(0.3);
        expect(posCrateX[1]).toBeCloseTo(posCrateY[0] ?? 0, 2);
        expect(posCharX[1]).toBeCloseTo(posCharY[0] ?? 0, 2);
        expect(f.world.get(charY, CharacterController).unwrap().grounded).toBe(true);
        expect(f.world.get(charX, CharacterController).unwrap().grounded).toBe(true);
      } finally {
        f.world.removeSystem(FixedUpdate, driver).unwrap();
      }
    } finally {
      f.dispose();
    }
  });

  it('cleans up controllers on component removal and despawn without leaking custom up across entity reuse', async () => {
    const f = await createFixture();
    try {
      // X-up wall at x = 10.5 and Y-up floor at y = 0.
      f.spawnBox([10, 0, 0], [0.5, 5, 5]);
      f.spawnBox([0, -0.5, 0], [5, 0.5, 5]);

      const first = f.spawnCharacter([11.31, 0, 0], { quat: QUAT_X_UP });
      f.step();

      f.movement.moveAndSlide(first, vec3.create(-0.05, 0, 0), { up: [1, 0, 0] });
      expect(f.world.get(first, CharacterController).unwrap().grounded).toBe(true);
      expect(f.physics.kccCache.size).toBe(1);

      // Removing CharacterController destroys the cached native controller.
      f.world.removeComponent(first, CharacterController).unwrap();
      f.step();
      expect(f.physics.kccCache.size).toBe(0);

      // Despawn and spawn a new character (reusing ECS table slot).
      f.world.despawn(first).unwrap();
      f.step();
      expect(f.physics.kccCache.size).toBe(0);

      const reused = f.spawnCharacter([11.31, 0, 0], { quat: QUAT_X_UP });
      f.step();
      // Omitting options.up must default to Y-up, so the X-up wall does NOT ground the new character.
      f.movement.moveAndSlide(reused, vec3.create(-0.05, 0, 0));
      expect(f.world.get(reused, CharacterController).unwrap().grounded).toBe(false);
      expect(f.physics.kccCache.size).toBe(1);

      // Teleport onto Y-up floor: grounds cleanly with default Y-up.
      f.physics.teleport(reused, vec3.create(0, 0.81, 0));
      f.world.set(reused, Transform, { quat: QUAT_Y_UP }).unwrap();
      f.step();
      f.movement.moveAndSlide(reused, vec3.create(0, -0.05, 0));
      expect(f.world.get(reused, CharacterController).unwrap().grounded).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it('allows a query-only consumer without creating character controllers or extra simulation steps', async () => {
    const f = await createFixture();
    try {
      const wall = f.spawnBox([10, 0, 0], [0.5, 5, 5]);
      // Custom consumer manages its own entity without CharacterController and without moveAndSlide.
      const customActor = f.world
        .spawn(
          { component: Transform, data: { pos: [12, 0, 0], quat: QUAT_X_UP } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.5 },
          },
        )
        .unwrap();

      const createKccSpy = vi.spyOn(f.physics.raw, 'createCharacterController');
      const stepSpy = vi.spyOn(f.physics, 'step');
      try {
        f.step();
        expect(stepSpy).toHaveBeenCalledTimes(1);

        const shapeHit = f.movement
          .castShape?.(
            { kind: 'capsule', radius: 0.3, halfHeight: 0.5 },
            { position: [12, 0, 0], rotation: QUAT_X_UP },
            [-1, 0, 0],
            3,
            { excludeEntities: [customActor] },
          )
          .unwrap();
        expect(shapeHit).toBeDefined();
        expect(shapeHit?.entity).toBe(wall);
        expect(shapeHit?.normal[0]).toBeCloseTo(1, 3);

        const rayHit = f.movement.raycast(
          vec3.create(12, 0, 0),
          vec3.create(-1, 0, 0),
          3,
          undefined,
          { excludeEntities: [customActor] },
        );
        expect(rayHit).toBeDefined();
        expect(rayHit?.entity).toBe(wall);
        expect(rayHit?.normal[0]).toBeCloseTo(1, 3);

        const overlap = f.movement
          .overlapShape?.(
            { kind: 'sphere', radius: 0.2 },
            { position: [10.4, 0, 0] },
            { excludeEntities: [customActor] },
          )
          .unwrap();
        expect(overlap).toContain(wall);

        const closest = f.movement
          .closestPoint?.([11.5, 0, 0], 5, { excludeEntities: [customActor] })
          .unwrap();
        expect(closest?.entity).toBe(wall);
        expect(closest?.point[0]).toBeCloseTo(10.5, 3);

        const contacts = f.movement.getCurrentContacts?.(customActor).unwrap();
        expect(contacts).toBeDefined();

        // Zero KCCs created and zero extra physics steps triggered by queries.
        expect(createKccSpy).not.toHaveBeenCalled();
        expect(f.physics.kccCache.size).toBe(0);
        expect(stepSpy).toHaveBeenCalledTimes(1);
      } finally {
        createKccSpy.mockRestore();
        stepSpy.mockRestore();
      }
    } finally {
      f.dispose();
    }
  });
});
