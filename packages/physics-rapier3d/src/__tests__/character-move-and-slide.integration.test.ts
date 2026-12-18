import { defineSystem, FixedTime, FixedUpdate, World } from '@forgeax/engine-ecs';
import { quat, vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { afterEach, expect, it } from 'vitest';
import { PhysicsStepSimulation, PhysicsSyncBackend, registerPhysicsSystems } from '../physics-sync';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';

const STAND = 0.81; // capsule half-height 0.5 + radius 0.3 + controller offset
const GRAVITY = 9.81;
const JUMP_SPEED = 5;
const COYOTE_SECONDS = 0.1;
const WINDOW_SPENT = 1e9;
const CEILING_SHARE = 0.5;

const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0).reverse()) release();
});

type Box = {
  pos: [number, number, number];
  half: [number, number, number];
  quat?: [number, number, number, number];
};

/** Game-owned character controller state driven directly by PhysicsWorld.moveAndSlide (D24). */
interface PlayerMotionState {
  verticalVelocity: number;
  airSeconds: number;
  velocityX: number;
  velocityY: number;
  velocityZ: number;
}

/** A character on a floor, driven by plain game code calling `physics.moveAndSlide`. */
async function stage(
  options: { boxes?: Box[]; fixedDeltaSeconds?: number; start?: [number, number, number] } = {},
) {
  const rapier = await loadRapier3D();
  if ('code' in rapier) throw rapier;
  const world = new World(
    options.fixedDeltaSeconds === undefined
      ? {}
      : { time: { fixedDeltaSeconds: options.fixedDeltaSeconds } },
  );
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  registerPhysicsComponents(world);
  const physics = createRapier3DPhysicsWorld(rapier);
  world.insertResource(PhysicsWorldResource, physics);
  const releaseScene = registerPropagateTransforms(world);
  const releasePhysics = registerPhysicsSystems(world);
  const box = ({ pos, half, quat: boxQuat }: Box) =>
    world
      .spawn(
        { component: Transform, data: boxQuat ? { pos, quat: boxQuat } : { pos } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: half } },
      )
      .unwrap();
  box({ pos: [0, -0.5, 0], half: [4, 0.5, 4] });
  for (const extra of options.boxes ?? []) box(extra);
  const character = world
    .spawn(
      { component: Transform, data: { pos: options.start ?? [0, STAND, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.5 },
      },
      { component: CharacterController, data: {} },
    )
    .unwrap();
  const intent = { velocityX: 0, velocityZ: 0, jump: false };
  const motion: PlayerMotionState = {
    verticalVelocity: 0,
    airSeconds: 0,
    velocityX: 0,
    velocityY: 0,
    velocityZ: 0,
  };
  const desired = vec3.create();
  const stepPlayer = (dt: number) => {
    if (!(dt > 0) || !physics.hasBody(character)) return vec3.create();
    const wasGrounded = world.get(character, CharacterController).unwrap().grounded;
    let airSeconds = wasGrounded ? 0 : motion.airSeconds + dt;
    let vertical = motion.verticalVelocity;
    if (intent.jump && airSeconds <= COYOTE_SECONDS) {
      vertical = JUMP_SPEED;
      airSeconds = WINDOW_SPENT;
    }
    vertical -= GRAVITY * dt;
    if (wasGrounded && vertical < 0) vertical = -GRAVITY * dt;
    desired[0] = intent.velocityX * dt;
    desired[1] = vertical * dt;
    desired[2] = intent.velocityZ * dt;
    const applied = physics.moveAndSlide(character, desired);
    const appliedY = applied[1] ?? 0;
    if (world.get(character, CharacterController).unwrap().grounded) {
      if (vertical < 0) vertical = 0;
    } else if (vertical > 0 && appliedY < vertical * dt * CEILING_SHARE) {
      vertical = 0;
    }
    motion.verticalVelocity = vertical;
    motion.airSeconds = airSeconds;
    motion.velocityX = (applied[0] ?? 0) / dt;
    motion.velocityY = appliedY / dt;
    motion.velocityZ = (applied[2] ?? 0) / dt;
    return applied;
  };

  let ticks = 0;
  const drive = defineSystem({
    name: 'test-character-move-and-slide',
    after: [PhysicsSyncBackend],
    before: [PhysicsStepSimulation],
    queries: [],
    fn() {
      ticks++;
      stepPlayer(world.getResource(FixedTime).delta);
      intent.jump = false;
    },
  });
  world.addSystem(FixedUpdate, drive).unwrap();
  releases.push(() => {
    world.removeSystem(FixedUpdate, drive).unwrap();
    releasePhysics();
    releaseScene();
    physics.dispose();
  });
  const step = options.fixedDeltaSeconds ?? 1 / 60;
  return {
    world,
    physics,
    character,
    intent,
    motion,
    stepPlayer,
    ticks: () => ticks,
    run(seconds: number) {
      for (let elapsed = 0; elapsed < seconds - 1e-9; elapsed += step) world.update(step).unwrap();
    },
    pos: () => world.get(character, Transform).unwrap().pos,
    grounded: () => world.get(character, CharacterController).unwrap().grounded,
  };
}

it('guards cleanly before the native body exists', async () => {
  const s = await stage();
  expect(s.physics.hasBody(s.character)).toBe(false);
  const applied = s.stepPlayer(1 / 60);
  expect(Array.from(applied)).toEqual([0, 0, 0]);
  expect(s.motion.verticalVelocity).toBe(0);
});

it('falls, lands and rests without accumulating fall speed', async () => {
  const s = await stage({ start: [0, 3, 0] });
  s.run(0.25);
  expect(s.grounded()).toBe(false);
  expect(s.motion.verticalVelocity).toBeLessThan(-1);
  expect(s.motion.velocityY).toBeLessThan(-1);
  s.run(2);
  expect(s.grounded()).toBe(true);
  expect(s.pos()[1]).toBeCloseTo(STAND, 1);
  expect(s.motion.verticalVelocity).toBe(0);
  expect(s.motion.airSeconds).toBe(0);
}, 20_000);

it('jumps to the height predicted by game code and lands', async () => {
  const s = await stage();
  s.run(0.5);
  const ground = s.pos()[1] ?? 0;
  s.intent.jump = true;
  let apex = ground;
  for (let frame = 0; frame < 90; frame++) {
    s.run(1 / 60);
    apex = Math.max(apex, s.pos()[1] ?? 0);
  }
  expect(apex - ground).toBeGreaterThan(1.15);
  expect(apex - ground).toBeLessThan(1.35);
  expect(s.grounded()).toBe(true);
  expect(s.pos()[1]).toBeCloseTo(ground, 1);
}, 20_000);

it('reaches the same jump height at different fixed rates', async () => {
  const apex = async (fixedDeltaSeconds: number) => {
    const s = await stage({ fixedDeltaSeconds });
    s.run(0.5);
    const ground = s.pos()[1] ?? 0;
    s.intent.jump = true;
    let top = ground;
    for (let elapsed = 0; elapsed < 1.2; elapsed += fixedDeltaSeconds) {
      s.run(fixedDeltaSeconds);
      top = Math.max(top, s.pos()[1] ?? 0);
    }
    return top - ground;
  };
  expect(Math.abs((await apex(1 / 60)) - (await apex(1 / 120)))).toBeLessThan(0.15);
}, 30_000);

it('ignores mid-air jump after coyote grace window expires', async () => {
  const s = await stage({ start: [0, 4, 0] });
  s.run(0.3);
  expect(s.grounded()).toBe(false);
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motion.verticalVelocity).toBeLessThan(0);
}, 20_000);

it('accepts one coyote jump after leaving a ledge and rejects repeated mid-air input', async () => {
  const s = await stage({
    boxes: [{ pos: [0, 0.5, 0], half: [1, 0.5, 1] }],
    start: [0.5, 1 + STAND, 0],
  });
  s.run(0.5);
  expect(s.grounded()).toBe(true);
  s.intent.velocityX = 4;
  let left = false;
  for (let frame = 0; frame < 60 && !left; frame++) {
    s.run(1 / 60);
    left = !s.grounded();
  }
  expect(left).toBe(true);
  s.run(2 / 60);
  expect(s.motion.airSeconds).toBeLessThanOrEqual(COYOTE_SECONDS);
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motion.verticalVelocity).toBeGreaterThan(4);
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motion.verticalVelocity).toBeLessThan(JUMP_SPEED - GRAVITY / 60);
}, 20_000);

it('stops rising when hitting a ceiling', async () => {
  const s = await stage({ boxes: [{ pos: [0, 2 * STAND + 0.3 + 0.25, 0], half: [2, 0.25, 2] }] });
  s.run(0.5);
  s.intent.jump = true;
  s.run(0.2);
  expect(s.motion.verticalVelocity).toBeLessThanOrEqual(0);
  s.run(0.6);
  expect(s.grounded()).toBe(true);
}, 20_000);

it('resolves horizontal movement cleanly against a wall and adheres to a gentle slope', async () => {
  const slopeRot = quat.fromAxisAngle([0, 0, 1], -Math.PI / 12); // 15 deg downhill along +X
  const s = await stage({
    boxes: [
      { pos: [2, 1, 0], half: [0.25, 1, 4] },
      {
        pos: [-1, 0.2, 0],
        half: [1.5, 0.2, 2],
        quat: [slopeRot[0], slopeRot[1], slopeRot[2], slopeRot[3]],
      },
    ],
    start: [-1.5, 1.5, 0],
  });
  s.run(0.8);
  expect(s.grounded()).toBe(true);
  s.intent.velocityX = 2.5;
  s.run(0.4);
  expect(s.grounded()).toBe(true);
  s.run(2);
  expect(Math.abs(s.motion.velocityX)).toBeLessThan(0.05);
  expect(s.pos()[0]).toBeLessThan(1.5);
}, 20_000);
